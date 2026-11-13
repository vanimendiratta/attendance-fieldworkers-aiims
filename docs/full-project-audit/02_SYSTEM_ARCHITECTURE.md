# 02 — System Architecture & Data Flow

**Project:** AIIMS CDER Fieldworker Attendance & Enterprise Management System (EMS)  
**Workspace:** `/Users/vanimendiratta/Desktop/attendance`  

---

## 1. Architectural Narrative & Integration Model

The AIIMS CDER Attendance & EMS application utilizes a **modular monolith** architecture written in Node.js (Express 5.2). It cleanly separates client presentation, API routing, security middleware, domain business logic, and dual persistence engines.

### Key Subsystems:
1. **Attendance Core (`src/`):**
   - Manages fieldworker enrollment, biometric photo recognition, GPS boundary matching, and daily timesheets.
   - Authoritative data store: **PostgreSQL** (hosted via Supabase cloud or institutional database).
2. **Enterprise Management System (`ems/`):**
   - Implements full Central Civil Services (CCS) Leave Rules, dynamic rule evaluations, balance ledgers, and multi-tier approval workflows.
   - Authoritative data store: **SQLite** (`ems.sqlite`), mounted directly by `server.js` at `/api/ems`.
3. **Cross-Subsystem Integration:**
   - Unified administrative entry point: The Admin Operations Portal (`public/admin.html`) dynamically initializes the EMS client (`public/ems_client.js`) inside `#viewEmsAdmin`.
   - Shared Session Inactivity Protocol: Both systems enforce an identical 30-minute sliding window inactivity policy and atomic single-active-session rules.

---

## 2. Architectural Diagrams

### Diagram 1: Overall Application Architecture

```mermaid
graph TD
    subgraph Clients["Presentation Layer (Client Browsers)"]
        UI_EMP["Fieldworker Portal<br/>(public/index.html)"]
        UI_ADM["Admin Portal<br/>(public/admin.html)"]
        UI_EMS["EMS Interface<br/>(public/ems_client.js)"]
    end

    subgraph Security["Security & Edge Middleware"]
        SEC_CTX["Request Context & Tracing<br/>(X-Request-Id)"]
        SEC_HDR["Security Headers<br/>(CSP, HSTS, X-Frame)"]
        SEC_CORS["CORS & CSRF Gate<br/>(Allowed Origins)"]
        SEC_AUTH["Auth Middleware Suite<br/>(verifySessionState)"]
    end

    subgraph Core["Backend Application (Express 5.2)"]
        ROUTER_ATT["Attendance API Router<br/>(90 Endpoints)"]
        ROUTER_EMS["EMS API Router<br/>(46 Endpoints)"]
        
        SVC_ATT["Attendance Service"]
        SVC_GEO["Geo & Field-Site Service"]
        SVC_2FA["TOTP 2FA Service"]
        SVC_IMG["Image & Sharp WebP Engine"]
        SVC_BKP["Backup & Verification Engine"]
        
        SVC_LR["EMS Leave Rule Engine"]
        SVC_LL["EMS Double-Entry Ledger"]
        SVC_LS["EMS Credit Scheduler"]
    end

    subgraph Persistence["Persistence & Storage Layer"]
        DB_PG[("PostgreSQL 16+<br/>(Supabase/Local)<br/>14 Tables, 12 Migrations")]
        DB_SQLITE[("SQLite 3<br/>(ems.sqlite)<br/>15 Tables, 7 Migrations")]
        OBJ_GARAGE[("Garage S3 Compatible<br/>Object Storage")]
        FS_BACKUP[("Encrypted Backup Tarballs<br/>(backups/*.enc.tar.gz)")]
    end

    UI_EMP --> SEC_CTX
    UI_ADM --> SEC_CTX
    UI_EMS --> SEC_CTX

    SEC_CTX --> SEC_HDR --> SEC_CORS --> SEC_AUTH

    SEC_AUTH --> ROUTER_ATT
    SEC_AUTH --> ROUTER_EMS

    ROUTER_ATT --> SVC_ATT
    ROUTER_ATT --> SVC_GEO
    ROUTER_ATT --> SVC_2FA
    ROUTER_ATT --> SVC_IMG
    ROUTER_ATT --> SVC_BKP

    ROUTER_EMS --> SVC_LR
    ROUTER_EMS --> SVC_LL
    ROUTER_EMS --> SVC_LS

    SVC_ATT --> DB_PG
    SVC_GEO --> DB_PG
    SVC_2FA --> DB_PG
    SVC_IMG --> OBJ_GARAGE
    SVC_IMG --> DB_PG
    SVC_BKP --> FS_BACKUP
    SVC_BKP --> DB_PG
    SVC_BKP --> DB_SQLITE

    SVC_LR --> DB_SQLITE
    SVC_LL --> DB_SQLITE
    SVC_LS --> DB_SQLITE
```

---

### Diagram 2: Authentication & Login Flow (Admin 2FA vs Employee Direct)

```mermaid
sequenceDiagram
    autonumber
    actor Admin as Employer Admin
    actor Emp as Fieldworker Employee
    participant Client as Web Browser
    participant API as Express Auth API
    participant TOTP as TOTP Service (crypto)
    participant Session as Session Service
    participant DB as PostgreSQL Database

    Note over Emp, DB: Employee Direct Login Flow
    Emp->>Client: Enters Employee ID & Password
    Client->>API: POST /api/auth/employee/login
    API->>DB: Query Employee & Password Hash
    DB-->>API: Employee Record
    API->>API: authService.verifyPassword(password, hash)
    API->>Session: getActiveSessionForUser(empId, 'employee')
    alt Active Session Exists
        Session-->>API: Existing Session Found
        API-->>Client: HTTP 409 Conflict (ACTIVE_SESSION_EXISTS)
    else No Active Session
        API->>Session: createSession(employee, 30m Inactivity)
        Session->>DB: INSERT INTO sessions
        API-->>Client: HTTP 200 OK + attendance_session Cookie
        Client->>Client: Open Fieldworker Portal
    end

    Note over Admin, DB: Mandatory Admin 2FA Login Flow
    Admin->>Client: Enters Admin Username & Password
    Client->>API: POST /api/auth/employer/login
    API->>DB: Query Organization & Admin Password Hash
    DB-->>API: Org Record (totp_enabled: 1)
    API->>API: authService.verifyPassword(password, hash)
    alt Password Invalid
        API-->>Client: HTTP 401 Unauthorized
    else Password Valid
        API->>DB: INSERT INTO admin_preauthchallenges (5 min TTL)
        API-->>Client: HTTP 200 { requires_2fa: true, challenge_token }
        Client->>Client: Show 2FA OTP Modal
        Admin->>Client: Enters 6-Digit OTP from Mobile App
        Client->>API: POST /api/auth/employer/verify-otp { challenge_token, otp }
        API->>DB: Validate Challenge Token (used: 0, not expired)
        API->>TOTP: Decrypt TOTP Secret (AES-256-GCM)
        API->>TOTP: verifyTotp(secret, otp, lastUsedCounter)
        alt OTP Invalid / Replayed
            API->>DB: Increment otp_failed_attempts (>=5 triggers 10m lockout)
            API-->>Client: HTTP 401 / 429
        else OTP Valid
            API->>DB: UPDATE admin_preauthchallenges SET used = 1
            API->>DB: UPDATE organizations SET totp_last_used_counter
            API->>Session: createSession(admin, 30m Inactivity)
            Session->>DB: INSERT INTO sessions
            API-->>Client: HTTP 200 OK + Cookie + Admin Session Token
            Client->>Client: Open Admin Operations Portal
        end
    end
```

---

### Diagram 3: Employee Check-In / Check-Out Lifecycle

```mermaid
sequenceDiagram
    autonumber
    actor Emp as Fieldworker Employee
    participant Browser as Web Browser (Camera & GPS)
    participant API as /api/attendance/punch
    participant Sharp as Image Storage Service (Sharp)
    participant Geo as Field-Site & Geofence Service
    participant Garage as Garage S3 Object Storage
    participant DB as PostgreSQL Database

    Emp->>Browser: Click "Check In" / "Check Out"
    Browser->>Browser: Request Geolocation (enableHighAccuracy: true)
    Browser->>Browser: Capture Front Camera Photo
    Browser->>API: POST /api/attendance/punch (Multipart Form: photo + coords)
    
    API->>API: Verify Employee Session (verifySessionState)
    API->>API: Validate GPS Latitude, Longitude & Accuracy <= max_gps_accuracy_m
    
    API->>Geo: evaluateFieldSitePresence(coords, employee.assigned_site_id)
    Geo->>Geo: Calculate Haversine Distance to Assigned Site
    alt Outside Site Radius
        Geo-->>API: Result: OUTSIDE_SITE (Flagged or Blocked based on org policy)
    else Within Site Radius
        Geo-->>API: Result: MATCHED_ASSIGNED_SITE (Verified)
    end
    
    API->>Sharp: Process Image Buffer
    Sharp->>Sharp: Resize to max 1280px, WebP (80%), Strip EXIF, Compute SHA-256
    
    alt Garage S3 Enabled
        Sharp->>Garage: PutObjectCommand(photos/YYYY-MM-DD/uuid.webp)
        Garage-->>Sharp: S3 ETag & Key
    else Local Fallback
        Sharp->>Sharp: Write to storage/checkins/uuid.webp
    end
    
    API->>DB: INSERT INTO attendance (coords, site_detection_result, photo_path, hash)
    API->>DB: INSERT INTO attendance_photos (metadata, storage_provider)
    API->>DB: INSERT INTO audit_logs (ATTENDANCE_PUNCH_SUCCESS)
    
    API-->>Browser: HTTP 200 OK (Punch Verified & Stored)
    Browser->>Emp: Display Success Status & Location Feedback
```

---

### Diagram 4: Admin Operations Workflow

```mermaid
graph TD
    A["Admin Authenticated via 2FA"] --> B{"Navigation Panel"}
    
    B -->|Overview| C["Live Operations Dashboard"]
    C --> C1["Real-Time Punch Feed"]
    C --> C2["Anomalies & GPS Rejection Alerts"]
    C --> C3["State/District Matrix"]

    B -->|Personnel| D["Employee Management"]
    D --> D1["Approve / Deactivate Employees"]
    D --> D2["Assign Field Sites & Teams"]
    D --> D3["Audit Facial Enrollment"]

    B -->|Attendance| E["Attendance Ledger & Records"]
    E --> E1["View Timesheets & Punch Photos"]
    E --> E2["Regularize Missed Punches (Audit-Logged)"]
    E --> E3["46-Column CSV Enterprise Export"]

    B -->|Boundaries| F["Geofencing & Sites"]
    F --> F1["Define Field Sites (Lat/Lng/Radius)"]
    F --> F2["Configure Hotel Stay Permits"]
    F --> F3["Interactive Leaflet Map Preview"]

    B -->|Governance| G["EMS Leave Management"]
    G --> G1["Review Leave Applications"]
    G --> G2["Multi-Tier Approval / Rejection"]
    G --> G3["Comp-Off Grants & Rule Tuning"]

    B -->|Security & Config| H["Settings & Security"]
    H --> H1["Organization Geofence Policy"]
    H --> H2["Two-Factor Authentication (2FA) Controls"]
    H --> H3["Immutable Security Audit Logs"]
    H --> H4["Trigger / Download Encrypted Backups"]
```

---

### Diagram 5: EMS Leave Governance & Rule Engine Workflow

```mermaid
flowchart TD
    START["Employee Submits Leave Request"] --> VAL["Backend Zod & Policy Validation"]
    
    VAL --> CHK_BAL{"Sufficient Balance in Leave Ledger?"}
    CHK_BAL -- No --> REJ_BAL["Reject: Insufficient Balance"]
    CHK_BAL -- Yes --> CHK_OVER{"Overlapping Dates?"}
    
    CHK_OVER -- Yes --> REJ_OVER["Reject: Overlapping Leave Period"]
    CHK_OVER -- No --> RULE_ENG["Evaluate Dynamic Rule Engine (CCS Rules)"]
    
    RULE_ENG --> EVAL_MAX["Check Max Continuous Days Limit"]
    RULE_ENG --> EVAL_SANDWICH["Evaluate Sandwich Rule Config (Intervening Holidays)"]
    RULE_ENG --> EVAL_PRORATA["Calculate Completed Month Entitlements"]
    
    EVAL_MAX & EVAL_SANDWICH & EVAL_PRORATA --> APP_STATUS["Record Created with Status: PENDING"]
    
    APP_STATUS --> TIER1{"Supervisor Approval"}
    TIER1 -- Rejected --> REJ_TIER1["Status: REJECTED (Reason Logged)"]
    TIER1 -- Approved --> TIER2{"Admin / HOD Approval"}
    
    TIER2 -- Rejected --> REJ_TIER2["Status: REJECTED (Reason Logged)"]
    TIER2 -- Approved --> LEDGER["Post Debit Transaction to leave_ledgers"]
    
    LEDGER --> UPD_STATUS["Status: APPROVED"]
    UPD_STATUS --> NOTIF["Dispatch Notification & Audit Log"]
```

---

### Diagram 6: Database Architecture (PostgreSQL vs SQLite)

```mermaid
erDiagram
    %% PostgreSQL Subsystem
    ORGANIZATIONS ||--o{ EMPLOYEES : employs
    ORGANIZATIONS ||--o{ GEOFENCES : defines
    ORGANIZATIONS ||--o{ SYSTEM_BACKUPS : maintains
    ORGANIZATIONS ||--o{ ADMIN_RECOVERY_CODES : secures
    EMPLOYEES ||--o{ ATTENDANCE : logs
    EMPLOYEES ||--o{ EMPLOYEE_HOTEL_STAYS : authorized_for
    ATTENDANCE ||--o| ATTENDANCE_PHOTOS : captures
    ORGANIZATIONS ||--o{ SESSIONS : creates

    ORGANIZATIONS {
        text id PK
        text name
        text admin_username
        text admin_password
        text totp_secret_encrypted
        int totp_enabled
        text totp_last_used_counter
        int otp_failed_attempts
        text otp_lockout_until
    }

    EMPLOYEES {
        text id PK
        text employer_id FK
        text name
        text email
        text assigned_site_id
        text face_descriptor
        int is_active
    }

    ATTENDANCE {
        text id PK
        text employee_id FK
        text checkin_time
        numeric checkin_lat
        numeric checkin_lng
        numeric checkin_accuracy
        text field_site_id
        numeric field_site_distance
        text site_detection_result
        text photo_path
        text storage_provider
    }

    SESSIONS {
        text id PK
        text session_type
        text user_id
        text employer_id
        text expires_at
        text last_activity
        int is_revoked
        varchar revocation_reason
    }

    %% SQLite EMS Subsystem
    EMS_USERS ||--o{ EMS_LEAVE_REQUESTS : applies
    EMS_USERS ||--o{ EMS_LEAVE_LEDGERS : tracks
    EMS_LEAVE_TYPES ||--o{ EMS_LEAVE_RULES : governs
    EMS_LEAVE_TYPES ||--o{ EMS_LEAVE_LEDGERS : categorized_by
    EMS_LEAVE_REQUESTS ||--o{ EMS_LEAVE_REQUEST_DATES : spans

    EMS_USERS {
        integer id PK
        text employee_id
        text email
        text password_hash
        text role
    }

    EMS_LEAVE_LEDGERS {
        integer id PK
        integer user_id FK
        integer leave_type_id FK
        text transaction_type
        numeric days
        numeric balance_after
    }
```

---

### Diagram 7: Photo Ingestion, Processing & Retrieval Flow

```mermaid
sequenceDiagram
    autonumber
    actor Client as Web Browser
    participant API as /api/attendance/punch
    participant Multer as Multer Memory Storage
    participant Sharp as Sharp Image Engine
    participant Garage as Garage S3 Cluster
    participant Proxy as /api/photos/presigned
    participant DB as PostgreSQL (attendance_photos)

    Client->>API: Multipart Upload (checkin_photo file)
    API->>Multer: Buffer in Memory (Reject if > 20MB or non-image MIME)
    Multer-->>API: Image Buffer
    
    API->>Sharp: Sharp(buffer).rotate().resize(1280, 1280, fit: inside)
    Sharp->>Sharp: .webp({ quality: 80 }).toBuffer()
    Sharp->>Sharp: crypto.createHash('sha256').update(webpBuffer)
    Sharp-->>API: Processed WebP Buffer + Dimensions + SHA-256 Hash
    
    API->>Garage: PutObjectCommand({ Bucket, Key: photos/YYYY-MM-DD/uuid.webp, Body })
    Garage-->>API: Object Created (HTTP 200)
    
    API->>DB: INSERT INTO attendance_photos (photo_key, bucket, sha256_hash, width, height)
    API-->>Client: Attendance Confirmed
    
    Note over Client, Garage: Photo Retrieval by Authenticated Admin
    Client->>Proxy: GET /api/photos/presigned?photo_id=uuid
    Proxy->>Proxy: requireAuthenticatedAdmin (Verify Admin Session)
    Proxy->>DB: Query photo record (Anti-IDOR validation)
    Proxy->>Garage: getSignedUrl(GetObjectCommand, { expiresIn: 900 })
    Garage-->>Proxy: Temporary Presigned URL (15-min TTL)
    Proxy-->>Client: HTTP 200 { presigned_url }
    Client->>Garage: GET /presigned_url
    Garage-->>Client: 200 OK (Render Photo)
```

---

### Diagram 8: API Request Processing Lifecycle

```mermaid
flowchart TD
    REQ["Incoming HTTP Request"] --> CTX["requestContextMiddleware<br/>Assign X-Request-Id & Start Timer"]
    
    CTX --> SEC_HDR["securityResponseHeaders<br/>Apply HSTS, CSP, X-Frame, X-Content-Type"]
    
    SEC_HDR --> CORS["CORS Gate<br/>Check Origin vs Whitelist"]
    CORS -- Origin Disallowed --> HTTP_403["HTTP 403 Forbidden (CSRF_ORIGIN_DENIED)"]
    
    CORS -- Allowed --> BODY["express.json & urlencoded<br/>Enforce 20MB Request Limit"]
    
    BODY --> SPOOF["validateRequestHeaders<br/>Detect Host/IP Spoofing"]
    SPOOF -- Spoof Detected --> HTTP_400["HTTP 400 Bad Request"]
    
    SPOOF -- Valid --> CSRF["csrfProtection<br/>Check X-CSRF-Token on State-Mutating Verbs"]
    CSRF -- Invalid CSRF --> HTTP_403_CSRF["HTTP 403 CSRF Failed"]
    
    CSRF -- Valid --> ROUTE{"Matched Route Handler"}
    
    ROUTE -->|Protected Admin| AUTH_ADM["requireAuthenticatedAdmin<br/>Check session_type == 'admin' & Inactivity < 30m"]
    ROUTE -->|Protected Employee| AUTH_EMP["requireAuthenticatedEmployee<br/>Check session_type == 'employee' & Inactivity < 30m"]
    ROUTE -->|Public / Auth| PUB["Public Route Handler"]
    
    AUTH_ADM & AUTH_EMP --> ZOD["Zod Schema Validation<br/>Validate Body, Query & Params"]
    ZOD -- Schema Failure --> HTTP_400_ZOD["HTTP 400 Bad Request (Validation Details)"]
    
    ZOD -- Schema Valid --> SVC["Execute Domain Service Logic<br/>Database Queries & Transactions"]
    PUB --> SVC
    
    SVC --> RES["apiSuccess / apiError Formatter<br/>Standardized JSON Payload with meta.requestId"]
    RES --> CLIENT["HTTP Response Dispatched to Client"]
```


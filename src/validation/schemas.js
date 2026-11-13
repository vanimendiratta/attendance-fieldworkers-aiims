'use strict';

const { z } = require('zod');

// ---------------------------------------------------------------------------
// 1. Authentication Schemas
// ---------------------------------------------------------------------------

const employeeLoginSchema = z.object({
  employee_id: z.string({ required_error: 'Employee ID is required' })
    .trim()
    .min(1, 'Employee ID cannot be empty'),
  password: z.string({ required_error: 'Password is required' })
    .min(1, 'Password cannot be empty')
});

const adminLoginSchema = z.object({
  username: z.string({ required_error: 'Username is required' })
    .trim()
    .min(1, 'Username cannot be empty'),
  password: z.string({ required_error: 'Password is required' })
    .min(1, 'Password cannot be empty')
});

const employeeSignupSchema = z.object({
  name: z.string({ required_error: 'Full Name is required' })
    .trim()
    .min(2, 'Name must be at least 2 characters')
    .max(100, 'Name cannot exceed 100 characters'),
  dob: z.string({ required_error: 'Date of Birth is required' })
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date of Birth must be in YYYY-MM-DD format')
    .refine((val) => {
      const birth = new Date(val);
      if (isNaN(birth.getTime())) return false;
      const today = new Date();
      let age = today.getFullYear() - birth.getFullYear();
      const m = today.getMonth() - birth.getMonth();
      if (m < 0 || (m === 0 && today.getDate() < birth.getDate())) age--;
      return age >= 18;
    }, { message: 'Employee must be at least 18 years of age.' }),
  email: z.string({ required_error: 'Official email is required' })
    .trim()
    .email('Invalid email address format')
    .refine((val) => val.toLowerCase().includes('cder'), {
      message: "Official email must contain the AIIMS CDER project code identifier 'cder'."
    }),
  phone: z.string({ required_error: 'Mobile number is required' })
    .trim()
    .transform((val) => val.replace(/[\s\-\(\)\+]/g, ''))
    .refine((val) => /^[6-9]\d{9}$/.test(val.slice(-10)), {
      message: 'Mobile number must be a valid 10-digit Indian mobile number.'
    }),
  employee_id: z.string({ required_error: 'Employee ID is required' })
    .trim()
    .min(3, 'Employee ID must be at least 3 characters'),
  state: z.string({ required_error: 'Duty State / UT is required' })
    .trim()
    .min(1, 'Duty State / UT cannot be empty'),
  district: z.string().trim().optional(),
  password: z.string({ required_error: 'Password is required' })
    .min(8, 'Password must be at least 8 characters long')
    .refine((val) => /[A-Z]/.test(val), { message: 'Password must contain at least one uppercase letter' })
    .refine((val) => /[a-z]/.test(val), { message: 'Password must contain at least one lowercase letter' })
    .refine((val) => /[0-9]/.test(val), { message: 'Password must contain at least one digit' })
    .refine((val) => /[^A-Za-z0-9]/.test(val), { message: 'Password must contain at least one special character' })
}).passthrough();

const passwordChangeSchema = z.object({
  employee_id: z.string().trim().optional(),
  current_password: z.string().optional(),
  new_password: z.string({ required_error: 'New password is required' })
    .min(8, 'New password must be at least 8 characters')
    .refine((val) => /[A-Z]/.test(val), { message: 'Password must contain at least one uppercase letter' })
    .refine((val) => /[a-z]/.test(val), { message: 'Password must contain at least one lowercase letter' })
    .refine((val) => /[0-9]/.test(val), { message: 'Password must contain at least one digit' })
    .refine((val) => /[^A-Za-z0-9]/.test(val), { message: 'Password must contain at least one special character' }),
  confirm_password: z.string().optional()
}).refine((data) => {
  if (data.confirm_password && data.new_password !== data.confirm_password) {
    return false;
  }
  return true;
}, {
  message: 'New password and confirmation do not match',
  path: ['confirm_password']
});

// ---------------------------------------------------------------------------
// 2. Attendance & Geolocation Schemas
// ---------------------------------------------------------------------------

const checkinSchema = z.object({
  employee_id: z.string({ required_error: 'Employee ID is required' }).trim().min(1),
  photo: z.string({ required_error: 'Attendance photograph is required' }).min(1),
  latitude: z.number({ required_error: 'Latitude is required' }).min(-90).max(90),
  longitude: z.number({ required_error: 'Longitude is required' }).min(-180).max(180),
  accuracy: z.number().optional().nullable(),
  workMode: z.enum(['OFFICE', 'FIELD', 'HOME', 'TRAVEL', 'HOLIDAY_DUTY']).optional().default('OFFICE'),
  state: z.string().optional(),
  district: z.string().optional(),
  notes: z.string().max(500).optional(),
  field_site_notes: z.string().max(500).optional()
}).passthrough();

const checkoutSchema = z.object({
  employee_id: z.string({ required_error: 'Employee ID is required' }).trim().min(1),
  photo: z.string({ required_error: 'Checkout photograph is required' }).min(1),
  latitude: z.number({ required_error: 'Latitude is required' }).min(-90).max(90),
  longitude: z.number({ required_error: 'Longitude is required' }).min(-180).max(180),
  accuracy: z.number().optional().nullable(),
  notes: z.string().max(500).optional()
}).passthrough();

// ---------------------------------------------------------------------------
// 3. EMS Leave Schemas
// ---------------------------------------------------------------------------

const emsLeaveApplicationSchema = z.object({
  leave_type: z.string({ required_error: 'Leave type is required' }).trim().min(1),
  start_date: z.string({ required_error: 'Start date is required' }).regex(/^\d{4}-\d{2}-\d{2}$/, 'Start date must be YYYY-MM-DD'),
  end_date: z.string({ required_error: 'End date is required' }).regex(/^\d{4}-\d{2}-\d{2}$/, 'End date must be YYYY-MM-DD'),
  reason: z.string({ required_error: 'Reason is required' }).trim().min(3, 'Reason must be at least 3 characters').max(1000)
}).refine((data) => data.start_date <= data.end_date, {
  message: 'End date cannot be prior to start date',
  path: ['end_date']
});

// ---------------------------------------------------------------------------
// 4. Query & Pagination Schemas
// ---------------------------------------------------------------------------

const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(500).optional().default(50),
  search: z.string().trim().max(100).optional(),
  sortBy: z.string().trim().max(50).optional(),
  sortOrder: z.enum(['ASC', 'DESC', 'asc', 'desc']).optional().default('DESC'),
  status: z.string().optional(),
  work_mode: z.string().optional(),
  state: z.string().optional(),
  district: z.string().optional(),
  team_id: z.string().optional(),
  employee_id: z.string().optional()
}).passthrough();

module.exports = {
  employeeLoginSchema,
  adminLoginSchema,
  employeeSignupSchema,
  passwordChangeSchema,
  checkinSchema,
  checkoutSchema,
  emsLeaveApplicationSchema,
  paginationQuerySchema
};


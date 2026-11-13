'use strict';

/**
 * Accessible Searchable Combobox Component for States & Districts
 *
 * Replaces conventional select dropdowns with an interactive, filterable input
 * that filters matching items in real time as the user types (e.g., typing 'D' shows Delhi).
 *
 * Features:
 * - Dynamic typeahead filtering
 * - Full keyboard navigation (ArrowUp, ArrowDown, Enter, Escape)
 * - Clear "No matching results found" state
 * - Automatic prevention of invalid manually entered values
 * - Seamless synchronization with underlying native <select> elements
 * - Cascading State -> District dependency management
 */

(function() {
  class SearchableSelect {
    /**
     * @param {HTMLSelectElement} selectEl
     * @param {Object} [options]
     * @param {string} [options.placeholder]
     * @param {Function} [options.onChange]
     */
    constructor(selectEl, options = {}) {
      if (!selectEl || selectEl._searchableInstance) return;
      this.selectEl = selectEl;
      this.options = options;
      this.highlightedIndex = -1;
      this.items = [];
      this.isOpen = false;

      this.init();
      selectEl._searchableInstance = this;
    }

    init() {
      // Hide native select visually while keeping it accessible to forms and scripts
      this.selectEl.style.position = 'absolute';
      this.selectEl.style.opacity = '0';
      this.selectEl.style.height = '0';
      this.selectEl.style.width = '0';
      this.selectEl.style.pointerEvents = 'none';
      this.selectEl.tabIndex = -1;

      // Wrapper
      this.wrapper = document.createElement('div');
      this.wrapper.className = 'searchable-select-wrapper';
      this.selectEl.parentNode.insertBefore(this.wrapper, this.selectEl);
      this.wrapper.appendChild(this.selectEl);

      // Search input
      this.input = document.createElement('input');
      this.input.type = 'text';
      this.input.className = 'searchable-input ' + (this.selectEl.className.replace('form-select', '').trim());
      this.input.placeholder = this.options.placeholder || this.selectEl.getAttribute('placeholder') || 'Type or select...';
      this.input.autocomplete = 'off';
      this.input.disabled = this.selectEl.disabled;
      this.wrapper.appendChild(this.input);

      // Dropdown menu
      this.dropdown = document.createElement('div');
      this.dropdown.className = 'searchable-dropdown';
      this.wrapper.appendChild(this.dropdown);

      // Load items from <option> elements
      this.refreshOptions();

      // Set initial value from selectEl
      this.syncFromSelect();

      // Event Listeners
      this.input.addEventListener('focus', () => this.open());
      this.input.addEventListener('click', () => this.open());
      this.input.addEventListener('input', () => this.onInput());
      this.input.addEventListener('keydown', (e) => this.onKeydown(e));
      this.input.addEventListener('blur', () => this.onBlur());

      // Mutation observer to sync when native select options or disabled state changes
      this.observer = new MutationObserver(() => {
        this.refreshOptions();
        this.syncFromSelect();
        this.input.disabled = this.selectEl.disabled;
      });
      this.observer.observe(this.selectEl, { childList: true, attributes: true, attributeFilter: ['disabled', 'value'] });

      // Close on outside click
      document.addEventListener('click', (e) => {
        if (!this.wrapper.contains(e.target)) {
          this.close();
        }
      });
    }

    refreshOptions() {
      const opts = Array.from(this.selectEl.options);
      this.items = opts
        .filter(o => o.value !== '')
        .map(o => ({
          value: o.value,
          label: o.text || o.value
        }));
    }

    syncFromSelect() {
      const selectedOpt = this.selectEl.options[this.selectEl.selectedIndex];
      if (selectedOpt && selectedOpt.value) {
        this.input.value = selectedOpt.text;
      } else {
        this.input.value = '';
      }
    }

    open() {
      if (this.selectEl.disabled) return;
      this.renderOptions(this.items);
      this.dropdown.classList.add('open');
      this.isOpen = true;
      this.highlightedIndex = -1;
    }

    close() {
      this.dropdown.classList.remove('open');
      this.isOpen = false;
      this.highlightedIndex = -1;
    }

    onInput() {
      const query = this.input.value.trim().toLowerCase();
      this.open();
      const filtered = this.items.filter(item => item.label.toLowerCase().includes(query));
      this.renderOptions(filtered, query);
    }

    onKeydown(e) {
      if (!this.isOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        this.open();
        e.preventDefault();
        return;
      }

      const options = this.dropdown.querySelectorAll('.searchable-option');
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (options.length === 0) return;
        this.highlightedIndex = (this.highlightedIndex + 1) % options.length;
        this.updateHighlight(options);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (options.length === 0) return;
        this.highlightedIndex = (this.highlightedIndex - 1 + options.length) % options.length;
        this.updateHighlight(options);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (this.highlightedIndex >= 0 && options[this.highlightedIndex]) {
          options[this.highlightedIndex].click();
        }
      } else if (e.key === 'Escape') {
        this.close();
      }
    }

    updateHighlight(options) {
      options.forEach((opt, idx) => {
        if (idx === this.highlightedIndex) {
          opt.classList.add('highlighted');
          opt.scrollIntoView({ block: 'nearest' });
        } else {
          opt.classList.remove('highlighted');
        }
      });
    }

    onBlur() {
      // Delay closing to allow option click to register
      setTimeout(() => {
        this.close();
        // Prevent invalid manually entered values: reset to actual valid select value
        const currentVal = this.selectEl.value;
        const matchingItem = this.items.find(i => i.value === currentVal);
        if (matchingItem) {
          this.input.value = matchingItem.label;
        } else if (!currentVal) {
          this.input.value = '';
        }
      }, 200);
    }

    renderOptions(items, query = '') {
      this.dropdown.innerHTML = '';
      if (items.length === 0) {
        const noRes = document.createElement('div');
        noRes.className = 'searchable-no-results';
        noRes.textContent = query ? `No results matching "${query}"` : 'No options available';
        this.dropdown.appendChild(noRes);
        return;
      }

      items.forEach((item, index) => {
        const optDiv = document.createElement('div');
        optDiv.className = 'searchable-option' + (item.value === this.selectEl.value ? ' selected' : '');
        optDiv.textContent = item.label;

        optDiv.addEventListener('mousedown', (e) => {
          e.preventDefault(); // Keep input focus
          this.selectValue(item.value, item.label);
        });

        this.dropdown.appendChild(optDiv);
      });
    }

    selectValue(val, label) {
      this.selectEl.value = val;
      this.input.value = label;
      this.close();

      // Trigger native change and input events
      const changeEvt = new Event('change', { bubbles: true });
      const inputEvt = new Event('input', { bubbles: true });
      this.selectEl.dispatchEvent(changeEvt);
      this.selectEl.dispatchEvent(inputEvt);

      if (typeof this.options.onChange === 'function') {
        this.options.onChange(val, label);
      }
    }

    setValue(val) {
      this.selectEl.value = val;
      this.syncFromSelect();
    }
  }

  // Global helper to convert target select elements
  window.makeSearchable = function(elementOrId, options = {}) {
    const el = typeof elementOrId === 'string' ? document.getElementById(elementOrId) : elementOrId;
    if (!el) return null;
    return new SearchableSelect(el, options);
  };

  // Auto-initialize standard state/district dropdowns when DOM is ready
  function autoInitSearchables() {
    const targetIds = [
      { id: 'signupState', placeholder: 'Search State / UT...' },
      { id: 'signupDistrict', placeholder: 'Search District...' },
      { id: 'selectFieldState', placeholder: 'Search Duty State / UT...' },
      { id: 'selectFieldDistrict', placeholder: 'Search Duty District...' },
      { id: 'attendanceFilterState', placeholder: 'Filter by State / UT...' },
      { id: 'attendanceFilterDistrict', placeholder: 'Filter by District...' },
      { id: 'teamStateSelect', placeholder: 'Search State / UT...' },
      { id: 'teamDistrictSelect', placeholder: 'Search District...' }
    ];

    targetIds.forEach(({ id, placeholder }) => {
      const el = document.getElementById(id);
      if (el) {
        window.makeSearchable(el, { placeholder });
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', autoInitSearchables);
  } else {
    autoInitSearchables();
  }
})();


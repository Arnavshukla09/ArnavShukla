(() => {
  'use strict';

  const form = document.getElementById('contact-form');
  if (!form) return;

  const fields = ['name', 'email', 'message'].map((name) => form.elements.namedItem(name));
  const button = form.querySelector('button[type="submit"]');
  const buttonLabel = button.querySelector('span');
  const status = document.getElementById('contact-status');
  const counter = document.getElementById('contact-message-count');
  let pending = false;
  let submissionId;
  let submissionContents;

  function showStatus(message, state = '') {
    status.textContent = message;
    status.dataset.state = state;
  }

  function showFieldError(field, message) {
    document.getElementById(`${field.id}-error`).textContent = message;
    field.setAttribute('aria-invalid', message ? 'true' : 'false');
    field.setCustomValidity(message);
  }

  function updateCounter() {
    counter.textContent = `${form.elements.message.value.length.toLocaleString('en-US')} / 5,000`;
  }

  // A retry after a lost response keeps the same ID, so one message is sent once.
  // Changing the contents starts a new submission.
  form.addEventListener('input', (event) => {
    if (fields.includes(event.target)) showFieldError(event.target, '');
    updateCounter();
    submissionId = undefined;
    submissionContents = undefined;
    if (!pending) showStatus('');
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (pending) return;

    fields.forEach((field) => {
      field.value = field.value.trim();
      showFieldError(field, '');
    });
    updateCounter();

    const values = Object.fromEntries(fields.map((field) => [field.name, field.value]));
    if (!values.name) showFieldError(fields[0], 'Please enter your name.');
    if (!values.email) showFieldError(fields[1], 'Please enter your email address.');
    if (values.message.length < 10) showFieldError(fields[2], 'Please write at least 10 characters.');
    if (!form.reportValidity()) return;

    const contents = JSON.stringify(values);
    if (!submissionId || submissionContents !== contents) {
      // crypto.randomUUID is available on HTTPS and localhost. The fallback also
      // uses random bytes so previews on other origins can generate an ID.
      submissionId = typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (digit) =>
          (Number(digit) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(digit) / 4)))).toString(16));
      submissionContents = contents;
    }

    pending = true;
    button.disabled = true;
    buttonLabel.textContent = 'Sending…';
    form.setAttribute('aria-busy', 'true');
    fields.forEach((field) => { field.readOnly = true; });
    showStatus('Sending your message…');

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(form.action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        credentials: 'same-origin',
        signal: controller.signal,
        body: JSON.stringify({
          ...values,
          company: form.elements.company.value,
          submissionId,
        }),
      });
      const result = await response.json().catch(() => null);

      if (!response.ok || result?.ok !== true) {
        if (result?.fields && typeof result.fields === 'object') {
          fields.forEach((field) => {
            const message = result.fields[field.name];
            if (typeof message === 'string') showFieldError(field, message);
          });
        }
        const message = typeof result?.error === 'string'
          ? result.error
          : 'Your message could not be sent. Please try again, or email me directly.';
        showStatus(message, 'error');
        return;
      }

      form.reset();
      fields.forEach((field) => showFieldError(field, ''));
      updateCounter();
      submissionId = undefined;
      submissionContents = undefined;
      showStatus('Message sent. Thank you for reaching out! I’ll reply to your email.', 'success');
    } catch {
      showStatus('I couldn’t confirm your message was sent. Your text is saved here — please try again, or email me directly.', 'error');
    } finally {
      clearTimeout(timeout);
      pending = false;
      button.disabled = false;
      buttonLabel.textContent = 'Send message';
      form.removeAttribute('aria-busy');
      fields.forEach((field) => { field.readOnly = false; });
    }
  });

  form.hidden = false;
})();

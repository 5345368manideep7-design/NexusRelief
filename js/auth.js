/**
 * NexusRelief Login & Registration Client Controller
 */
(() => {
  const EYE_OPEN =
    '<svg viewBox="0 0 24 24"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF =
    '<svg viewBox="0 0 24 24"><path d="M3 3l18 18"/><path d="M10.6 10.6a2 2 0 002.8 2.8"/><path d="M9.9 5.1A10.4 10.4 0 0112 5c6.5 0 10 7 10 7a16.8 16.8 0 01-3.3 4.3"/><path d="M6.6 6.6A16.5 16.5 0 002 12s3.5 7 10 7a10.4 10.4 0 004.5-1"/></svg>';

  function showAlert(message, kind = "error") {
    const el = document.getElementById("authAlert");
    if (!el) return;
    el.textContent = message;
    el.className = `auth-alert ${kind}`;
  }

  function clearAlert() {
    const el = document.getElementById("authAlert");
    if (!el) return;
    el.textContent = "";
    el.className = "auth-alert";
  }

  // Show/hide password toggles
  document.querySelectorAll(".pw-toggle[data-toggle-pw]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = document.getElementById(btn.dataset.togglePw);
      if (!target) return;
      const showing = target.type === "text";
      target.type = showing ? "password" : "text";
      btn.setAttribute("aria-pressed", String(!showing));
      btn.setAttribute("aria-label", showing ? "Show password" : "Hide password");
      btn.innerHTML = showing ? EYE_OPEN : EYE_OFF;
    });
  });

  // Live password strength indicator on register page
  function evaluatePasswordStrength(pw) {
    const hasLen = pw.length >= 8;
    const hasLetter = /[A-Za-z]/.test(pw);
    const hasNum = /\d/.test(pw);
    const hasUpperOrSym = /[A-Z]/.test(pw) || /[^A-Za-z0-9]/.test(pw);
    const extraLen = pw.length >= 12;

    let score = 0;
    if (hasLen) score += 1;
    if (hasLetter && hasNum) score += 1;
    if (hasUpperOrSym) score += 1;
    if (extraLen && hasLetter && hasNum) score += 1;

    return { score, hasLen, hasLetter, hasNum, hasUpperOrSym };
  }

  const regPw = document.getElementById("regPassword");
  if (regPw) {
    const updateMeter = () => {
      const pw = regPw.value;
      const res = evaluatePasswordStrength(pw);
      const segs = document.querySelectorAll(".strength-seg");
      const labelEl = document.getElementById("pwStrengthLabel");

      const labels = ["Enter password", "Weak", "Fair", "Good", "Strong"];
      const colors = ["#e5e7eb", "#ef4444", "#f59e0b", "#2563eb", "#10b981"];

      segs.forEach((seg, idx) => {
        seg.style.background = pw.length > 0 && idx < res.score ? colors[res.score] : "#e5e7eb";
      });

      if (labelEl) {
        labelEl.textContent = pw.length === 0 ? labels[0] : labels[Math.max(1, res.score)];
        labelEl.style.color = pw.length === 0 ? "#6b7280" : colors[Math.max(1, res.score)];
      }

      document.getElementById("hintLen")?.classList.toggle("met", res.hasLen);
      document.getElementById("hintLetter")?.classList.toggle("met", res.hasLetter);
      document.getElementById("hintNumber")?.classList.toggle("met", res.hasNum);
      document.getElementById("hintSpecial")?.classList.toggle("met", res.hasUpperOrSym);
    };
    regPw.addEventListener("input", updateMeter);
    updateMeter();
  }

  // Login Form Submit
  const loginForm = document.getElementById("loginForm");
  if (loginForm) {
    loginForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      clearAlert();

      const email = document.getElementById("loginEmail").value.trim();
      const password = document.getElementById("loginPassword").value;
      const remember_me = Boolean(document.getElementById("loginRemember")?.checked);
      const btn = document.getElementById("loginSubmitBtn");

      if (!email || !password) {
        showAlert("Please enter both your email address and password.");
        return;
      }

      btn.disabled = true;
      btn.textContent = "Signing in...";
      try {
        const resp = await fetch("/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ email, password, remember_me }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          showAlert(data.detail || "Unable to sign in. Please check your credentials.");
          btn.disabled = false;
          btn.textContent = "Log In";
          return;
        }
        window.location.href = data.redirect_to || "/user/dashboard";
      } catch (_err) {
        showAlert("Network error connecting to NexusRelief server.");
        btn.disabled = false;
        btn.textContent = "Log In";
      }
    });
  }

  // Register Form Submit
  const registerForm = document.getElementById("registerForm");
  if (registerForm) {
    registerForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      clearAlert();

      const full_name = document.getElementById("regName").value.trim();
      const email = document.getElementById("regEmail").value.trim();
      const password = document.getElementById("regPassword").value;
      const confirm_password = document.getElementById("regConfirm").value;
      const btn = document.getElementById("regSubmitBtn");

      if (full_name.length < 2) {
        showAlert("Full name must be at least 2 characters.");
        return;
      }
      if (!email || !email.includes("@")) {
        showAlert("Please enter a valid email address.");
        return;
      }
      if (password.length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
        showAlert("Password must be at least 8 characters and include a letter and a number.");
        return;
      }
      if (password !== confirm_password) {
        showAlert("Password and confirm password do not match.");
        return;
      }

      btn.disabled = true;
      btn.textContent = "Creating account...";
      try {
        const resp = await fetch("/api/auth/register", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ full_name, email, password, confirm_password }),
        });
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          showAlert(data.detail || "Unable to create account.");
          btn.disabled = false;
          btn.textContent = "Create Account";
          return;
        }
        window.location.href = data.redirect_to || "/user/dashboard";
      } catch (_err) {
        showAlert("Network error connecting to NexusRelief server.");
        btn.disabled = false;
        btn.textContent = "Create Account";
      }
    });
  }
})();

/* Sign in / sign up page. */

const form = document.getElementById("auth-form");
const usernameInput = document.getElementById("username");
const passwordInput = document.getElementById("password");
const errorBox = document.getElementById("auth-error");
const submit = document.getElementById("auth-submit");
const tabSignin = document.getElementById("tab-signin");
const tabSignup = document.getElementById("tab-signup");

let mode = "login";

function setMode(next) {
  mode = next;
  const signup = mode === "signup";
  tabSignin.classList.toggle("active", !signup);
  tabSignup.classList.toggle("active", signup);
  submit.textContent = signup ? "Create account" : "Sign in";
  passwordInput.autocomplete = signup ? "new-password" : "current-password";
  errorBox.classList.add("hidden");
}

function showError(message) {
  errorBox.textContent = message;
  errorBox.classList.remove("hidden");
}

tabSignin.addEventListener("click", () => setMode("login"));
tabSignup.addEventListener("click", () => setMode("signup"));

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const username = usernameInput.value.trim();
  const password = passwordInput.value;
  if (!username || !password) return;

  submit.disabled = true;
  errorBox.classList.add("hidden");
  try {
    const res = await fetch(`/api/auth/${mode === "signup" ? "signup" : "login"}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showError(data.error || "Something went wrong. Try again.");
      return;
    }
    location.replace("/");
  } catch {
    showError("Could not reach the server. Try again.");
  } finally {
    submit.disabled = false;
  }
});

// Already signed in? Go straight to the room.
fetch("/api/auth/me").then((res) => {
  if (res.ok) location.replace("/");
});

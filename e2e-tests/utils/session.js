// Reads, writes and removes the JWT the app keeps in localStorage under "token".
const TOKEN_KEY = 'token';

// Puts a token into localStorage. The page must already be on the app's origin.
async function setToken(page, token) {
  await page.evaluate(([k, t]) => localStorage.setItem(k, t), [TOKEN_KEY, token]);
}

async function getToken(page) {
  return page.evaluate((k) => localStorage.getItem(k), TOKEN_KEY);
}

async function clearToken(page) {
  await page.evaluate((k) => localStorage.removeItem(k), TOKEN_KEY);
}

// Opens the app and starts a session for an existing user (skips the login form).
async function loginAs(page, user) {
  await page.goto('/');
  await setToken(page, user.token);
  await page.reload();
}

module.exports = { TOKEN_KEY, setToken, getToken, clearToken, loginAs };

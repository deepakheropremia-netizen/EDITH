// Local runner. Bound to localhost on purpose: this app can read files on your machine.
// On Vercel the app is started through api/index.js instead.
import { app, PORT, describe } from './app.js';

app.listen(PORT, '127.0.0.1', () => {
  console.log(`Edith running at http://localhost:${PORT}  (${describe()})`);
});

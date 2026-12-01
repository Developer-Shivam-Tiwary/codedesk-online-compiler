# CodeDesk — Online Compiler

Online Java, Python, Node.js, C++, and C compiler with cloud hosting, nested folders, large file uploads, Google login for owners, and read-only shareable live execution links for viewers.

## Architecture

- **Frontend:** React + Vite + Tailwind CSS + CodeMirror 6
- **Backend:** Express (`server.ts`) with local OpenJDK, Python 3, GCC/G++, and Node.js execution inside Docker (plus automatic Wandbox fallback for Java when local JDK is unavailable)
- **Storage:** Turso (LibSQL, 5 GB free) for projects/folders/small files + Cloudflare R2 (10 GB free) for large uploaded code files (falls back to Firebase Firestore if Turso is unset)
- **Authentication:** Firebase Google Sign-In with server-side JWT verification

## Deploy to Render (Free Tier)

1. Push this repository to GitHub.
2. In **Render Dashboard**, click **New + → Blueprint** (or **Web Service** with Runtime = **Docker**) and connect this repository.
3. Add the following **Environment Variables** in Render:
   - `NODE_ENV=production`
   - `TURSO_DATABASE_URL`
   - `TURSO_AUTH_TOKEN`
   - `R2_ACCOUNT_ID`
   - `R2_ACCESS_KEY_ID`
   - `R2_SECRET_ACCESS_KEY`
   - `R2_BUCKET_NAME`
4. After deployment, verify `https://<your-render-url>/api/health` returns `"storageMode": "turso-r2"` and `"dbAlive": true`.
5. Add your Render domain (e.g. `your-app.onrender.com`) in **Firebase Console → Authentication → Settings → Authorized domains** so Google Login works on the hosted site.
6. *(Optional — Zero Sleep)* Create a free cron job on **cron-job.org** pinging `https://<your-render-url>/api/health` every 10 minutes.

## Local Development

```bash
npm install
npm run dev
```

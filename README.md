# TDMS — TESDA Document Management System

TDMS is a local-first Windows desktop application for managing assessment documents. Angular provides the interface; Electron coordinates local files and SQLite/FTS5 through a restricted preload API. Core application features do not require a network connection after installation.

## Download for Windows

Download the latest published Windows x64 installer from the [TDMS GitHub Releases page](https://github.com/CreateUserNane/TDMS/releases/latest). Open the latest release and download the `TDMS-Setup-*.exe` file under **Assets**. The current installer is unsigned, so Windows may display a publisher warning.

## Development

Install frontend dependencies in `frontend/tdms-frontend` and desktop dependencies in `desktop`, then run the Angular development server and Electron app in separate terminals:

```powershell
cd frontend/tdms-frontend
npm install
npm start
```

```powershell
cd desktop
npm install
npm start
```

The desktop development window expects Angular at `http://localhost:4200`.

## Verification and Windows package

```powershell
cd frontend/tdms-frontend
npm test -- --watch=false
npm run build
```

```powershell
cd desktop
npm test
npm run build
```

The desktop test command runs the isolated Electron smoke suite against synthetic fixtures. `npm run build` builds Angular and creates a Windows NSIS installer in `desktop/release`.

## Local data and behavior

The SQLite database and uploaded managed copies are stored under Electron's per-user application data directory. Selected folders are indexed in place; removing a selection does not remove its files. Index cleanup removes records only. Backups and restore operations are exposed in Settings.

The seven HTML documents under `design-reference/` are visual references; the running UI is implemented as Angular routes. Poppins is bundled locally with its OFL license in `frontend/tdms-frontend/public/fonts/OFL-Poppins.txt`. Other runtime libraries retain their license texts in their installed package directories.

OCR and field detection are best-effort. Detected assessment details remain unverified until a teacher confirms them.

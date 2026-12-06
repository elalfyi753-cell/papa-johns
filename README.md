# Papa Johns

1. Open this folder in VS Code (File > Open Folder).
2. Terminal (Ctrl+`):  npm install
3. Then:  npm start
4. Open http://localhost:3000

Admin (change the key first!):  set ADMIN_KEY, then send header  x-admin-key
  GET    /api/admin/orders
  GET    /api/admin/reservations
  DELETE /api/admin/reservations/:id
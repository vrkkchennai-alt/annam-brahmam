# Annam Brahmam online shop

Storefront, UPI checkout, order tracking and an admin panel. Orders are saved in a SQLite database (`data/shop.db`).

## Pages
- `/`: shop (products, cart, address, UPI payment, place order)
- `/track`: customers check order status with order number + mobile number
- `/admin`: you log in to see orders, verify payments, change status, edit prices and payment settings

## Run on your computer
Needs Node.js 22.13 or newer (uses its built-in SQLite, so nothing needs compiling). A "SQLite is an experimental feature" warning on start is normal.

    npm install
    ADMIN_PASSWORD=choose-a-strong-password npm start

Open http://localhost:3000 for the shop and http://localhost:3000/admin for admin.
On Windows PowerShell: `$env:ADMIN_PASSWORD="..."; npm start`

## First things to do in /admin → Payment settings
1. Your real UPI ID (from GPay business / bank app)
2. Your WhatsApp number (e.g. 919876543210)
3. Delivery charge and free-delivery limit

## Order flow
1. Customer pays the exact amount by UPI QR, then enters the 12-digit UTR and places the order → status **Check payment**
2. You match the UTR and amount in your bank/GPay app → set **Paid / confirmed**
3. Then **Packed → Shipped → Delivered**. Put a courier/tracking number in the note; the customer sees it on /track.
The same UTR can't be used twice. Prices are always taken from the server, never from the browser.

## Going live (hosting)
Any host that runs Node.js **with a persistent disk** works, e.g. Railway (add a Volume), Render (add a Disk), or a small VPS (Hostinger, DigitalOcean).
Set these environment variables:
- `ADMIN_PASSWORD`: required
- `DATA_DIR`: the mounted disk path (e.g. `/data`) so orders survive redeploys
- `PORT`: usually set by the host automatically

Back up `shop.db` regularly. Point your domain (e.g. from GoDaddy) to the host and turn on HTTPS.

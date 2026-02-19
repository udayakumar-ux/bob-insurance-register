import express from "express";
import { createServer as createViteServer } from "vite";
import Database from "better-sqlite3";
import path from "path";
import { google } from "googleapis";
import cookieSession from "cookie-session";

const db = new Database("insurance_register.db");

// Initialize Database
db.exec(`
  CREATE TABLE IF NOT EXISTS accounts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_number TEXT UNIQUE NOT NULL,
    customer_name TEXT NOT NULL,
    loan_amount REAL NOT NULL,
    loan_type TEXT NOT NULL,
    branch_code TEXT NOT NULL
  );
`);

// Check if insurance_policies table has the old schema
const tableInfo = db.prepare("PRAGMA table_info(insurance_policies)").all() as any[];
const hasOldColumns = tableInfo.some(col => col.name === 'policy_number' || col.name === 'insurer_name');

if (hasOldColumns) {
  console.log("Old schema detected in insurance_policies. Migrating...");
  db.exec("DROP TABLE insurance_policies");
}

db.exec(`
  CREATE TABLE IF NOT EXISTS insurance_policies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id INTEGER UNIQUE NOT NULL,
    coverage_amount REAL NOT NULL,
    expiry_date TEXT NOT NULL,
    premium_amount REAL,
    status TEXT DEFAULT 'Active',
    FOREIGN KEY (account_id) REFERENCES accounts (id)
  );
`);

// Seed data if empty
const accountCount = db.prepare("SELECT COUNT(*) as count FROM accounts").get() as { count: number };
if (accountCount.count === 0) {
  const insertAccount = db.prepare("INSERT INTO accounts (account_number, customer_name, loan_amount, loan_type, branch_code) VALUES (?, ?, ?, ?, ?)");
  const insertPolicy = db.prepare("INSERT INTO insurance_policies (account_id, coverage_amount, expiry_date, premium_amount, status) VALUES (?, ?, ?, ?, ?)");

  const accounts = [
    ['12345678901234', 'Rajesh Kumar', 5000000, 'Home Loan', 'BOB001'],
    ['98765432109876', 'Priya Sharma', 1500000, 'Car Loan', 'BOB002'],
    ['55566677788899', 'Amit Patel', 2500000, 'Business Loan', 'BOB001'],
  ];

  accounts.forEach((acc, index) => {
    const info = insertAccount.run(...acc);
    const accountId = info.lastInsertRowid;
    
    // Add a policy for the first two
    if (index === 0) {
      insertPolicy.run(accountId, 5000000, '2026-12-31', 12000, 'Active');
    } else if (index === 1) {
      insertPolicy.run(accountId, 1200000, '2025-05-15', 8500, 'Active');
    }
  });
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json());
  app.use(cookieSession({
    name: 'session',
    keys: ['bob-secret-key'],
    maxAge: 24 * 60 * 60 * 1000, // 24 hours
    secure: true,
    sameSite: 'none'
  }));

  const oauth2Client = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    `${process.env.APP_URL}/auth/google/callback`
  );

  // API Routes
  app.get("/api/dashboard/stats", (req, res) => {
    const totalAccounts = db.prepare("SELECT COUNT(*) as count FROM accounts").get() as { count: number };
    const insuredAccounts = db.prepare("SELECT COUNT(DISTINCT account_id) as count FROM insurance_policies WHERE status = 'Active'").get() as { count: number };
    const expiringSoon = db.prepare("SELECT COUNT(*) as count FROM insurance_policies WHERE expiry_date <= date('now', '+30 days') AND status = 'Active'").get() as { count: number };
    
    res.json({
      totalAccounts: totalAccounts.count,
      insuredAccounts: insuredAccounts.count,
      uninsuredAccounts: totalAccounts.count - insuredAccounts.count,
      expiringSoon: expiringSoon.count
    });
  });

  app.get("/api/accounts", (req, res) => {
    const accounts = db.prepare(`
      SELECT a.*, p.coverage_amount, p.expiry_date, p.status as insurance_status
      FROM accounts a
      LEFT JOIN insurance_policies p ON a.id = p.account_id
    `).all();
    res.json(accounts);
  });

  app.post("/api/accounts", (req, res) => {
    const { account_number, customer_name, loan_amount, loan_type, branch_code } = req.body;
    try {
      const info = db.prepare(`
        INSERT INTO accounts (account_number, customer_name, loan_amount, loan_type, branch_code)
        VALUES (?, ?, ?, ?, ?)
      `).run(account_number, customer_name, loan_amount, loan_type, branch_code);
      res.json({ success: true, id: info.lastInsertRowid });
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  });

  app.post("/api/insurance", (req, res) => {
    const { account_id, coverage_amount, expiry_date, premium_amount } = req.body;
    console.log("Updating insurance for account:", account_id, req.body);
    try {
      const info = db.prepare(`
        INSERT INTO insurance_policies (account_id, coverage_amount, expiry_date, premium_amount, status)
        VALUES (?, ?, ?, ?, 'Active')
        ON CONFLICT(account_id) DO UPDATE SET
          coverage_amount=excluded.coverage_amount,
          expiry_date=excluded.expiry_date,
          premium_amount=excluded.premium_amount
      `).run(account_id, coverage_amount, expiry_date, premium_amount);
      console.log("Insurance updated successfully:", info);
      res.json({ success: true, id: info.lastInsertRowid });
    } catch (error: any) {
      console.error("Error updating insurance:", error);
      res.status(400).json({ error: error.message });
    }
  });

  app.post("/api/accounts/delete", (req, res) => {
    const { id } = req.body;
    console.log(">>> DELETE REQUEST RECEIVED:", id);
    
    const accountId = Number(id);
    if (isNaN(accountId)) {
      return res.status(400).json({ error: "Invalid account ID" });
    }

    try {
      // Delete associated insurance policy first
      db.prepare("DELETE FROM insurance_policies WHERE account_id = ?").run(accountId);
      
      // Delete the account
      const info = db.prepare("DELETE FROM accounts WHERE id = ?").run(accountId);
      
      console.log(">>> DELETE SUCCESS. Changes:", info.changes);
      
      if (info.changes === 0) {
        return res.status(404).json({ error: "Account not found in database" });
      }

      res.json({ success: true, id: accountId });
    } catch (error: any) {
      console.error(">>> DELETE DATABASE ERROR:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // Google OAuth Routes
  app.get("/api/auth/google/url", (req, res) => {
    const url = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      scope: ['https://www.googleapis.com/auth/drive.file'],
      prompt: 'consent'
    });
    res.json({ url });
  });

  app.get("/auth/google/callback", async (req, res) => {
    const { code } = req.query;
    try {
      const { tokens } = await oauth2Client.getToken(code as string);
      req.session!.tokens = tokens;
      res.send(`
        <html>
          <body>
            <script>
              if (window.opener) {
                window.opener.postMessage({ type: 'OAUTH_AUTH_SUCCESS' }, '*');
                window.close();
              } else {
                window.location.href = '/';
              }
            </script>
            <p>Authentication successful. This window should close automatically.</p>
          </body>
        </html>
      `);
    } catch (error) {
      console.error("Error exchanging code for tokens:", error);
      res.status(500).send("Authentication failed");
    }
  });

  app.get("/api/auth/status", (req, res) => {
    res.json({ connected: !!req.session?.tokens });
  });

  app.post("/api/sync/drive", async (req, res) => {
    if (!req.session?.tokens) {
      return res.status(401).json({ error: "Not connected to Google Drive" });
    }

    try {
      oauth2Client.setCredentials(req.session.tokens);
      const drive = google.drive({ version: 'v3', auth: oauth2Client });

      const accounts = db.prepare(`
        SELECT a.*, p.coverage_amount, p.expiry_date, p.status as insurance_status
        FROM accounts a
        LEFT JOIN insurance_policies p ON a.id = p.account_id
      `).all();

      const content = JSON.stringify(accounts, null, 2);
      const fileName = `BOB_Insurance_Register_${new Date().toISOString().split('T')[0]}.json`;

      const listRes = await drive.files.list({
        q: `name = '${fileName}' and trashed = false`,
        fields: 'files(id, name)',
      });

      if (listRes.data.files && listRes.data.files.length > 0) {
        const fileId = listRes.data.files[0].id!;
        await drive.files.update({
          fileId,
          media: {
            mimeType: 'application/json',
            body: content,
          },
        });
      } else {
        await drive.files.create({
          requestBody: {
            name: fileName,
            mimeType: 'application/json',
          },
          media: {
            mimeType: 'application/json',
            body: content,
          },
        });
      }

      res.json({ success: true, fileName });
    } catch (error: any) {
      console.error("Sync error:", error);
      res.status(500).json({ error: error.message });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.join(__dirname, "dist")));
    app.get("*", (req, res) => {
      res.sendFile(path.join(__dirname, "dist", "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();

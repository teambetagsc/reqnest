import express from "express";
import { createServer } from "http";
import { Server } from "socket.io";
import { createServer as createViteServer } from "vite";
import path from "path";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { getDb } from "./db.ts";
import { v4 as uuidv4 } from "uuid";
import dotenv from "dotenv";

dotenv.config();

const JWT_SECRET = process.env.JWT_SECRET || "resqnet-secret-key-12345";
const PORT = 3000;

async function startServer() {
  const app = express();
  const httpServer = createServer(app);
  const io = new Server(httpServer, {
    cors: {
      origin: "*",
      methods: ["GET", "POST"]
    }
  });

  app.use(express.json());

  const db = await getDb();

  // Health check
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok", time: new Date().toISOString() });
  });

  // Socket authentication middleware
  io.use((socket, next) => {
    const token = socket.handshake.auth.token;
    if (!token) return next(new Error("Authentication error"));
    try {
      const decoded = jwt.verify(token, JWT_SECRET) as any;
      socket.data.user = decoded;
      next();
    } catch (err) {
      next(new Error("Authentication error"));
    }
  });

  io.on("connection", (socket) => {
    console.log(`User connected: ${socket.data.user.id}`);
    socket.join(`user:${socket.data.user.id}`);
    
    if (socket.data.user.role === 'volunteer') {
      socket.join('volunteers');
    }

    socket.on("update_location", async (data) => {
      const { lat, lng } = data;
      await db.run("UPDATE users SET lat = ?, lng = ? WHERE id = ?", [lat, lng, socket.data.user.id]);
      
      // Notify admin or others if needed
      io.to('admins').emit('volunteer_location_update', {
        userId: socket.data.user.id,
        lat,
        lng
      });
    });

    socket.on("disconnect", () => {
      console.log(`User disconnected: ${socket.data.user.id}`);
    });
  });

  // Auth Routes
  app.post("/api/auth/signup", async (req, res) => {
    const { email, password, name, role } = req.body;
    try {
      const hashedPassword = await bcrypt.hash(password, 10);
      const id = uuidv4();
      await db.run(
        "INSERT INTO users (id, email, password, name, role) VALUES (?, ?, ?, ?, ?)",
        [id, email, hashedPassword, name, role]
      );
      const token = jwt.sign({ id, email, role, name }, JWT_SECRET);
      res.json({ token, user: { id, email, role, name } });
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post("/api/auth/login", async (req, res) => {
    const { email, password } = req.body;
    const user = await db.get("SELECT * FROM users WHERE email = ?", [email]);
    if (!user || !(await bcrypt.compare(password, user.password))) {
      return res.status(401).json({ error: "Invalid credentials" });
    }
    const token = jwt.sign({ id: user.id, email: user.email, role: user.role, name: user.name }, JWT_SECRET);
    res.json({ token, user: { id: user.id, email: user.email, role: user.role, name: user.name } });
  });

  // Incident Routes
  app.post("/api/incidents", async (req, res) => {
    const { type, lat, lng, victimName } = req.body;
    const authHeader = req.headers.authorization;
    if (!authHeader) return res.status(401).json({ error: "Unauthorized" });
    
    try {
      const token = authHeader.split(" ")[1];
      const decoded = jwt.verify(token, JWT_SECRET) as any;
      const id = `H-${Math.floor(1000 + Math.random() * 9000)}`;
      
      await db.run(
        "INSERT INTO incidents (id, type, victim_id, status, lat, lng, victim_name) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [id, type, decoded.id, 'idle', lat, lng, victimName || decoded.name]
      );

      const incident = await db.get("SELECT * FROM incidents WHERE id = ?", [id]);
      
      // Notify all volunteers
      io.to('volunteers').emit('new_incident', incident);
      io.to('admins').emit('new_incident', incident);

      res.json(incident);
    } catch (err) {
      res.status(401).json({ error: "Unauthorized" });
    }
  });

  app.get("/api/incidents", async (req, res) => {
    const incidents = await db.all("SELECT * FROM incidents ORDER BY created_at DESC LIMIT 50");
    res.json(incidents);
  });

  app.post("/api/incidents/:id/accept", async (req, res) => {
    const { id } = req.params;
    const authHeader = req.headers.authorization;
    if (!authHeader) return res.status(401).json({ error: "Unauthorized" });

    try {
      const token = authHeader.split(" ")[1];
      const decoded = jwt.verify(token, JWT_SECRET) as any;
      
      if (decoded.role !== 'volunteer') return res.status(403).json({ error: "Only volunteers can accept" });

      await db.run(
        "UPDATE incidents SET responder_id = ?, status = ? WHERE id = ?",
        [decoded.id, 'en_route', id]
      );

      const incident = await db.get("SELECT * FROM incidents WHERE id = ?", [id]);
      const responder = await db.get("SELECT id, name, role, lat, lng FROM users WHERE id = ?", [decoded.id]);
      
      // Notify victim and others
      io.to(`user:${incident.victim_id}`).emit('incident_updated', { ...incident, responder });
      io.emit('incident_updated', { ...incident, responder });

      res.json({ ...incident, responder });
    } catch (err) {
      res.status(401).json({ error: "Unauthorized" });
    }
  });

  app.post("/api/incidents/:id/status", async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;
    
    await db.run("UPDATE incidents SET status = ? WHERE id = ?", [status, id]);
    const incident = await db.get("SELECT * FROM incidents WHERE id = ?", [id]);
    const responder = await db.get("SELECT id, name, role, lat, lng FROM users WHERE id = ?", [incident.responder_id]);

    io.to(`user:${incident.victim_id}`).emit('incident_updated', { ...incident, responder });
    io.emit('incident_updated', { ...incident, responder });

    res.json({ ...incident, responder });
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();

import { authenticateToken } from "../middleware/auth.js";
import {
  linkedDeviceRoom,
  listLinkedDevices,
  removeLinkedDevice,
} from "../services/linkedDevices.js";

// routes linked device requests to their handlers
export async function handleLinkedDeviceRoutes(req, res, io) {
  const root = "/api/auth/linked-devices";
  const path = req.url;
  if (path !== root && !path.startsWith(root + "/")) return false;

  // writes the linked device response
  function send(status, data) {
    res.setHeader("Cache-Control", "no-store");
    res.writeHead(status);
    res.end(JSON.stringify(data));
    return true;
  }

  const user = authenticateToken(req, res);
  if (!user) return true;
  if (req.method === "GET" && path === root) {
    return send(200, {
      devices: await listLinkedDevices(user.userId),
      currentId: req.linkedDeviceId,
    });
  }
  const id = path === root ? req.linkedDeviceId : path.slice(root.length + 1);
  if (req.method === "DELETE" && /^[a-f0-9-]{36}$/.test(id)) {
    const { rowsAffected } = await removeLinkedDevice(user.userId, id);
    if (rowsAffected) {
      const sockets = io.in(linkedDeviceRoom(id));
      sockets.emit("device-session-ended");
      sockets.disconnectSockets(true);
    }
    return send(200, { success: true });
  }
  return send(404, { error: "Device session route not found." });
}

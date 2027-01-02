#!/usr/bin/env node

// MCP Server for Claude MCP in Fayar kitsune extension.
// Started by Claude Code via stdio MCP transport.
//
// Operates in one of two modes:
// - PRIMARY: Owns the TCP port, accepts the extension + client connections
// - CLIENT: Port already taken by another session, connects as a client
//
// This allows multiple Claude Code sessions to share one browser extension.
//
// The primary's port accepts two kinds of connection:
// - the browser extension over WebSocket
// - client MCP servers (newline-delimited JSON, start with client_hello)
// (The original extension 1.0.0's native messaging host isn't accepted
// anymore; the 1.x releases still take it.)

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import net from "node:net";
import http from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { WebSocketServer } from "ws";
import { z } from "zod";
import { findFirefox, headlessClosed, keptProfileInUse, openToSignIn, startHeadless } from "./headless.js";

const DEFAULT_PORT = 18765;
// One version for the server, from package.json (bundled in the .mcpb). The
// extension is told it on connecting, to warn when the two differ.
const SERVER_VERSION = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf-8")).version;

// Before 2.0.0 this was ~/.config/open-claude-in-firefox/config.json.
const configPath = path.join(os.homedir(), ".config", "open-claude-in-fayarkitsune", "config.json");

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(configPath, "utf-8")) || {};
  } catch {
    return {};
  }
}

function getPort() {
  let { port } = readConfig();
  if (port === undefined || port === null || port === 0) return DEFAULT_PORT;
  if (typeof port === "string" && /^\s*\d+\s*$/.test(port)) port = Number(port); // "18800" worked before
  if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
  // (Node would take a string for a pipe's name, and stop at a number out of
  // range with a stack trace.) Not the default instead: a typo in a setup
  // kept apart from the usual browser would reach that browser.
  process.stderr.write(`${configPath}: "port" should be a whole number from 1 to 65535, not ${JSON.stringify(port)}.\n`);
  process.exit(1);
}

const TCP_PORT = getPort();

// --- Mode detection ---
// Try to bind the port. If it's taken, switch to client mode.
let mode = "primary"; // or "client"

// --- Shared state ---
// The browser extension's connection, whichever transport it came in on:
// { send(msg), close(), isOpen() }
let extensionConn = null;
// This session's headless Firefox while one runs (see "Headless browsing").
let headless = null;
const pendingRequests = new Map(); // id -> { resolve, reject, timer, tool, args, resent }
let requestIdCounter = 0;
// Request ids are unique across servers and restarts: the extension
// remembers which ones it ran (so a resent request isn't run twice), and a
// late answer meant for a server that's gone mustn't match another's.
const REQUEST_ID_PREFIX = randomUUID().slice(0, 8);

// How long a call may take; the extension is told what's left of it.
const TOOL_TIMEOUT_MS = 60000;
// Tools that wait, for the page or for the user, get the time they ask for
// (timeout, in seconds) and a margin; playing a profile gets minutes. The
// extension knows these tools too (LONG_TOOLS there).
const WAIT_DEFAULT_S = { wait_for: 120, request_user_action: 300 };
const WAIT_MAX_S = 600;
const PROFILE_PLAY_MS = 5 * 60000;
const LONGEST_CALL_MS = WAIT_MAX_S * 1000 + 15000;

function callTimeoutFor(tool, args) {
  if (Object.hasOwn(WAIT_DEFAULT_S, tool)) {
    const asked = Number(args?.timeout);
    const seconds = Number.isFinite(asked) && asked > 0 ? Math.min(asked, WAIT_MAX_S) : WAIT_DEFAULT_S[tool];
    return Math.max(TOOL_TIMEOUT_MS, seconds * 1000 + 15000);
  }
  if (tool === "record_profile" && args?.action === "play") return PROFILE_PLAY_MS;
  return TOOL_TIMEOUT_MS;
}

// When a call's outcome is unknown, Claude has to find out whether it
// happened before repeating it.
const UNKNOWN_OUTCOME =
  "It may or may not have been done. Before repeating it, check whether it took effect (a screenshot, read_page or get_page_text); if it did, don't repeat it. If you still can't tell, ask the user.";

// Primary mode: track client MCP server connections
const clientSockets = new Map(); // clientId -> socket
let clientIdCounter = 0;
// Map from prefixed request ID -> { clientId, originalId, tool, args, serverVersion, conn, resends }
const clientRequestMap = new Map();

// Client mode: TCP connection to the primary
let primarySocket = null;
let clientBuffer = Buffer.alloc(0);
// A primary answers client_hello at once; a program on the port that doesn't
// within this long isn't one.
const CLIENT_ACK_MS = 5000;
let foreignPortNoted = false;

// --- sendToExtension: works in both modes ---

// `signal` aborts when the user cancels the call in Claude: the extension is
// told to stop (tool_cancel), and stops what it still can.
// Within headless_browser's "run", it goes to the headless Firefox instead.
const inHeadless = new AsyncLocalStorage();

function sendToExtension(tool, args, signal, timeoutMs = TOOL_TIMEOUT_MS) {
  const browser = inHeadless.getStore();
  if (browser) return browser.call(tool, args, signal, timeoutMs);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Cancelled."));
      return;
    }
    // Quitting: its calls were cancelled, and a tool's next step (the next
    // tab to close, the upload after a yes) isn't sent after them.
    if (shuttingDown) {
      reject(new Error("This Claude session is closing, so it wasn't sent to the browser."));
      return;
    }
    const id = `${REQUEST_ID_PREFIX}-${++requestIdCounter}`;
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error(`Tool request timed out after ${Math.round(timeoutMs / 1000)}s. ${UNKNOWN_OUTCOME}`));
    }, timeoutMs);
    // conn: the browser connection it went out on; resends: see
    // detachExtension; expiresAt: when the timer above gives up.
    const entry = {
      resolve, reject, timer, tool, args, serverVersion: SERVER_VERSION, conn: null, resends: 0,
      expiresAt: Date.now() + timeoutMs,
    };
    pendingRequests.set(id, entry);
    signal?.addEventListener(
      "abort",
      () => {
        if (pendingRequests.get(id) !== entry) return; // already answered
        clearTimeout(timer);
        pendingRequests.delete(id);
        sendCancel(id);
        reject(new Error("Cancelled."));
      },
      { once: true }
    );

    if (mode === "primary") {
      if (!extensionConnected()) {
        clearTimeout(timer);
        pendingRequests.delete(id);
        reject(new Error("Browser extension is not connected. Make sure Firefox is running with the Claude MCP in Fayar kitsune extension installed and enabled."));
        return;
      }
      entry.conn = extensionConn;
      extensionConn.send({ id, type: "tool_request", tool, args, serverVersion: SERVER_VERSION, timeLeft: timeoutMs });
    } else {
      // Client mode: send to primary server
      if (!primarySocket || primarySocket.destroyed) {
        clearTimeout(timer);
        pendingRequests.delete(id);
        reject(new Error("Lost connection to primary MCP server."));
        return;
      }
      const msg = JSON.stringify({ id, type: "tool_request", tool, args, serverVersion: SERVER_VERSION, timeLeft: timeoutMs }) + "\n";
      primarySocket.write(msg);
    }
  });
}

function sendCancel(id) {
  if (mode === "primary") {
    cancelInExtension(id);
  } else if (primarySocket && !primarySocket.destroyed) {
    primarySocket.write(JSON.stringify({ type: "tool_cancel", id }) + "\n");
  }
}

// Tells the extension to stop a call. While it's away (its connection can drop
// and come back with the call still running there), the message waits for
// it: nothing else would stop that call. It keeps as long as a call can run.
const undeliveredCancels = new Map(); // id -> when it's not needed anymore

function cancelInExtension(id) {
  if (extensionConnected()) extensionConn.send({ type: "tool_cancel", id });
  else undeliveredCancels.set(id, Date.now() + LONGEST_CALL_MS);
}

function deliverCancels() {
  for (const [id, until] of undeliveredCancels) {
    if (Date.now() < until && extensionConnected()) extensionConn.send({ type: "tool_cancel", id });
  }
  undeliveredCancels.clear();
}

// --- Pidfile management ---

const pidfilePath = path.join(os.tmpdir(), `open-claude-in-fayarkitsune-mcp-${TCP_PORT}.pid`);

function writePidfile() {
  try { fs.writeFileSync(pidfilePath, String(process.pid)); } catch {}
}

function cleanupPidfile() {
  try {
    const content = fs.readFileSync(pidfilePath, "utf-8").trim();
    if (content === String(process.pid)) fs.unlinkSync(pidfilePath);
  } catch {}
}

let shuttingDown = false;

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (mode === "primary") cleanupPidfile();
  // Calls still running in the browser, this session's and those it
  // forwarded for others: no one will get their answers, so they're stopped
  // like a cancel rather than left acting on the page while the session that
  // takes over looks at it. (A client's calls stop when its connection to
  // this server closes.) The messages get a moment to leave before the
  // connection is cut.
  const running = mode === "primary" && extensionConnected() ? [...pendingRequests.keys(), ...clientRequestMap.keys()] : [];
  for (const id of running) extensionConn.send({ type: "tool_cancel", id });
  if (running.length) setTimeout(finishShutdown, 200);
  else finishShutdown();
}

function finishShutdown() {
  if (extensionConn) extensionConn.close();
  if (primarySocket && !primarySocket.destroyed) primarySocket.destroy();
  for (const [, sock] of clientSockets) {
    if (!sock.destroyed) sock.destroy();
  }
  for (const [, { reject, timer }] of pendingRequests) {
    clearTimeout(timer);
    reject(new Error("Server shutting down"));
  }
  pendingRequests.clear();
  if (mode === "primary") tcpServer.close();
  // (Firefox gets a few seconds to close by itself and save its profile, also
  // one that was closing already.)
  headless?.stop("this Claude session ended");
  headlessClosed().finally(() => process.exit(0));
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGHUP", shutdown);
process.stdin.on("end", shutdown);
process.stdin.resume();

// The end of stdin is how a server learns its Claude session is gone, but it
// can fail to come: on Windows, another process holding a copy of the pipe
// keeps it open. So the process that started this one is also looked for now
// and then. (Only this server stops: the browser extension connects to the
// next Claude session's server.)
const PARENT_CHECK_MS = 30000;
const parentPid = process.ppid;
setInterval(() => {
  try {
    process.kill(parentPid, 0); // only checks it's there
  } catch (err) {
    if (err.code === "ESRCH") shutdown();
  }
}, PARENT_CHECK_MS).unref();

// --- Primary mode: handle incoming TCP connections ---

function handleResponse(msg) {
  // Only an answer answers a call.
  if (msg.type !== "tool_response" && msg.type !== "tool_error") return;
  // Check if this response is for a client request (prefixed ID)
  if (msg.id && clientRequestMap.has(msg.id)) {
    const { clientId, originalId } = clientRequestMap.get(msg.id);
    clientRequestMap.delete(msg.id);
    const clientSocket = clientSockets.get(clientId);
    if (clientSocket && !clientSocket.destroyed) {
      const fwd = JSON.stringify({ ...msg, id: originalId }) + "\n";
      clientSocket.write(fwd);
    }
    return;
  }

  // Otherwise it's for a local request
  if (msg.id && pendingRequests.has(msg.id)) {
    const { resolve, reject, timer } = pendingRequests.get(msg.id);
    clearTimeout(timer);
    pendingRequests.delete(msg.id);
    if (msg.type === "tool_error") {
      reject(new Error(msg.error || "Tool execution failed"));
    } else {
      resolve(msg.result);
    }
  }
}

// What the extension said last about headless browsing, for clients that
// connect later: { conn, line }.
let headlessTold = null;

function processLine(line, conn) {
  if (!line) return;
  try {
    const msg = JSON.parse(line);
    if (msg.type === "heartbeat") return;
    if (msg.type === "extension_hello") {
      // Which browser (Firefox profile) this is: requests are only resent to
      // the same one (see detachExtension).
      if (conn && typeof msg.browserId === "string") conn.browserId = msg.browserId;
      return;
    }
    if (msg.type === "headless_changed") {
      if (conn !== extensionConn) return;
      headlessChanged(msg);
      headlessTold = { conn, line: JSON.stringify({ type: "headless_changed", on: msg.on, blockedSites: msg.blockedSites }) + "\n" };
      for (const socket of clientSockets.values()) {
        if (!socket.destroyed) socket.write(headlessTold.line);
      }
      return;
    }
    handleResponse(msg);
  } catch {}
}

// --- Browser extension connection (WebSocket) ---

function extensionConnected() {
  return extensionConn !== null && extensionConn.isOpen();
}

// Returns false if another browser is already connected.
function attachExtension(conn) {
  if (extensionConnected()) return false;
  // One still closing: its calls need the same care as if it had closed.
  if (extensionConn) detachExtension(extensionConn);
  extensionConn = conn;
  return true;
}

// How often a request is sent again after the browser's connection drops
// (e.g. dropping twice in a row).
const MAX_RESENDS = 3;
// With less time left than this, a request isn't sent again: the extension
// keeps 5 seconds of a call for itself, and wouldn't start it anymore.
const MIN_RESEND_TIME_MS = 6000;

function detachExtension(conn) {
  if (extensionConn !== conn) return;
  extensionConn = null;
  // Only the requests that went out on this connection, this session's and
  // those forwarded from client sessions: one sent after a reconnect
  // already reached the new connection and mustn't repeat.
  const sentOnIt = (map) => [...map].filter(([, entry]) => entry.conn === conn).map(([id]) => id);
  const inFlight = sentOnIt(pendingRequests);
  const forwarded = sentOnIt(clientRequestMap);
  if (inFlight.length === 0 && forwarded.length === 0) return;
  // Give the extension a few seconds to reconnect, then resend. The
  // extension may have run it already: from 2.1.0 on it remembers what it
  // ran and doesn't run an action twice (see handleToolRequest there), and
  // says which browser it is (extension_hello). A request is only resent to
  // the same browser (another Firefox profile may have connected meanwhile),
  // and never to an extension that didn't say which browser it is: one
  // before 2.1.0 keeps no such record and would run the action again.
  // With it goes the time left before this server gives up on the call.
  const disconnected = `Browser extension disconnected. ${UNKNOWN_OUTCOME}`;
  // (Not while this session is quitting: its calls were cancelled.)
  const canResend = (entry) =>
    !shuttingDown &&
    extensionConnected() &&
    Boolean(conn.browserId) &&
    conn.browserId === extensionConn.browserId &&
    entry.resends < MAX_RESENDS &&
    entry.expiresAt - Date.now() >= MIN_RESEND_TIME_MS;
  const resend = (id, entry) => {
    entry.resends++;
    entry.conn = extensionConn;
    extensionConn.send({
      id, type: "tool_request", tool: entry.tool, args: entry.args, serverVersion: entry.serverVersion,
      resent: true, timeLeft: Math.max(0, entry.expiresAt - Date.now()),
    });
  };
  setTimeout(() => {
    for (const id of inFlight) {
      const entry = pendingRequests.get(id);
      if (!entry) continue; // answered or timed out meanwhile
      if (canResend(entry)) {
        resend(id, entry);
      } else {
        clearTimeout(entry.timer);
        pendingRequests.delete(id);
        entry.reject(new Error(disconnected));
      }
    }
    for (const id of forwarded) {
      const entry = clientRequestMap.get(id);
      if (!entry) continue; // answered, or the client left
      if (canResend(entry)) {
        resend(id, entry);
      } else {
        clientRequestMap.delete(id);
        const clientSocket = clientSockets.get(entry.clientId);
        if (clientSocket && !clientSocket.destroyed) {
          clientSocket.write(JSON.stringify({ id: entry.originalId, type: "tool_error", error: disconnected }) + "\n");
        }
      }
    }
  }, 5000);
}

// WebSocket upgrades are handed to this (non-listening) HTTP server. Only
// moz-extension:// origins are accepted, so web pages can't connect.
const httpServer = http.createServer((req, res) => {
  res.writeHead(426, { "Content-Type": "text/plain" });
  res.end("WebSocket upgrade required\n");
});
const wss = new WebSocketServer({ noServer: true });

httpServer.on("upgrade", (req, socket, head) => {
  const origin = req.headers.origin || "";
  if (!origin.startsWith("moz-extension://")) {
    process.stderr.write(`Rejected WebSocket connection from origin "${origin}"\n`);
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return;
  }
  wss.handleUpgrade(req, socket, head, setupExtensionWebSocket);
});

function setupExtensionWebSocket(ws) {
  // Before anything else: an error on a socket without a listener (a bad
  // frame, say, even on one about to be refused) would crash the server.
  ws.on("error", () => {});
  const conn = {
    send: (msg) => ws.send(JSON.stringify(msg)),
    close: () => ws.terminate(),
    isOpen: () => ws.readyState === ws.OPEN,
    browserId: null, // from extension_hello
  };
  if (!attachExtension(conn)) {
    ws.close(1008, "Another browser profile is already connected.");
    return;
  }
  process.stderr.write("Browser extension connected\n");
  // Tell the extension which server it's talking to, so it can warn when the
  // two versions differ (e.g. Firefox updated the extension, the .mcpb not).
  conn.send({ type: "server_hello", version: SERVER_VERSION });
  deliverCancels();
  ws.on("message", (data) => processLine(data.toString("utf-8"), conn));
  ws.on("close", () => {
    if (extensionConn === conn) process.stderr.write("Browser extension disconnected\n");
    detachExtension(conn);
  });
}

function refuseUnknownPeer(socket) {
  process.stderr.write("Refused a connection that is neither the extension nor a Claude session\n");
  socket.destroy();
}

const tcpServer = net.createServer((socket) => {
  // Without an error listener, a peer that resets the connection (any local
  // program that connects and quits) is an uncaught exception that takes this
  // server down, and every Claude session using it loses the browser. This
  // one covers the socket for its whole life, whatever it turns out to be.
  socket.on("error", () => {});

  // Classification:
  // - "GET " means an HTTP request: the extension's WebSocket handshake
  //   (a web page gets no further: see the origin check).
  // - Client MCP servers send client_hello immediately.
  // - Anything else, or silence for 500ms, is refused.
  let classified = false;
  let earlyBuffer = Buffer.alloc(0);

  const classifyTimeout = setTimeout(() => {
    if (!classified) {
      classified = true;
      refuseUnknownPeer(socket);
    }
  }, 500); // 500ms is plenty for a local client_hello

  // Gone before it said anything: there's nothing to set up.
  socket.on("close", () => {
    classified = true;
    clearTimeout(classifyTimeout);
  });

  socket.on("data", function onEarlyData(chunk) {
    if (classified) return; // Already classified, data handler was replaced
    earlyBuffer = Buffer.concat([earlyBuffer, chunk]);

    if (earlyBuffer.length >= 4 && earlyBuffer.toString("latin1", 0, 4) === "GET ") {
      classified = true;
      clearTimeout(classifyTimeout);
      socket.removeListener("data", onEarlyData);
      socket.pause();
      socket.unshift(earlyBuffer);
      httpServer.emit("connection", socket);
      socket.resume();
      return;
    }

    // The start of "GET ", cut short by TCP: wait for the rest.
    if (earlyBuffer.length < 4 && "GET ".startsWith(earlyBuffer.toString("latin1"))) return;

    // Only a client_hello line can follow; anything not starting like JSON
    // is refused right away.
    const first = earlyBuffer.toString("latin1").trimStart()[0];
    if (first !== undefined && first !== "{") {
      classified = true;
      clearTimeout(classifyTimeout);
      socket.removeListener("data", onEarlyData);
      refuseUnknownPeer(socket);
      return;
    }

    const newlineIdx = earlyBuffer.indexOf(10);
    if (newlineIdx === -1) return; // No full line yet, keep buffering

    const firstLine = earlyBuffer.subarray(0, newlineIdx).toString("utf-8").trim();
    try {
      const firstMsg = JSON.parse(firstLine);
      if (firstMsg.type === "client_hello") {
        classified = true;
        clearTimeout(classifyTimeout);
        socket.removeListener("data", onEarlyData);
        setupClientConnection(socket, earlyBuffer.subarray(newlineIdx + 1));
        return;
      }
    } catch {}

    classified = true;
    clearTimeout(classifyTimeout);
    socket.removeListener("data", onEarlyData);
    refuseUnknownPeer(socket);
  });
});

function setupClientConnection(socket, initialBuffer) {
  const clientId = String(++clientIdCounter);
  clientSockets.set(clientId, socket);
  process.stderr.write(`Client MCP server connected (client ${clientId})\n`);

  // Send ack
  socket.write(JSON.stringify({ type: "client_ack", clientId }) + "\n");
  if (headlessTold && headlessTold.conn === extensionConn) socket.write(headlessTold.line);

  let buffer = initialBuffer;

  function processClientData() {
    let idx;
    while ((idx = buffer.indexOf(10)) !== -1) {
      const line = buffer.subarray(0, idx).toString("utf-8").trim();
      buffer = buffer.subarray(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.type === "tool_request" && msg.id && shuttingDown) {
          socket.write(JSON.stringify({ id: msg.id, type: "tool_error", error: "The Claude session connected to the browser is closing; try again in a few seconds." }) + "\n");
        } else if (msg.type === "tool_request" && msg.id) {
          // Forward to the extension with a prefixed ID, and the version of
          // the client's server: its tools are the ones Claude sees there
          // (a client before 2.0.0 doesn't say it: "").
          // (With this server's own prefix: a client before 2.1.0 numbers its
          // requests from 1 again, also after another session took over.)
          const prefixedId = `c${REQUEST_ID_PREFIX}-${clientId}_${msg.id}`;
          const serverVersion = typeof msg.serverVersion === "string" ? msg.serverVersion : "";
          const timeLeft = typeof msg.timeLeft === "number" ? Math.min(Math.max(0, msg.timeLeft), LONGEST_CALL_MS) : TOOL_TIMEOUT_MS;
          // tool/args are kept so the request can be resent after a reconnect
          const entry = {
            clientId, originalId: msg.id, tool: msg.tool, args: msg.args, serverVersion, conn: extensionConn, resends: 0,
            expiresAt: Date.now() + timeLeft,
          };
          clientRequestMap.set(prefixedId, entry);

          if (!extensionConnected()) {
            // Send error back to client
            socket.write(JSON.stringify({ id: msg.id, type: "tool_error", error: "Browser extension is not connected." }) + "\n");
            clientRequestMap.delete(prefixedId);
          } else {
            extensionConn.send({ ...msg, id: prefixedId, serverVersion, timeLeft });
          }
        } else if (msg.type === "tool_cancel" && msg.id) {
          // The client's user cancelled the call: pass it on.
          const prefixedId = `c${REQUEST_ID_PREFIX}-${clientId}_${msg.id}`;
          if (clientRequestMap.delete(prefixedId)) cancelInExtension(prefixedId);
        }
      } catch {}
    }
  }

  // Process initial buffer
  processClientData();

  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    processClientData();
  });

  socket.on("close", () => {
    clientSockets.delete(clientId);
    // Clean up any pending client requests: nobody is waiting for them, and
    // the session is gone, so the extension stops what it can of them.
    for (const [prefixedId, info] of clientRequestMap) {
      if (info.clientId === clientId) {
        clientRequestMap.delete(prefixedId);
        cancelInExtension(prefixedId);
      }
    }
    process.stderr.write(`Client MCP server disconnected (client ${clientId})\n`);
  });
}

// --- Client mode: connect to primary ---

function startClientMode() {
  mode = "client";
  process.stderr.write(`Port ${TCP_PORT} in use. Connecting as client to primary MCP server...\n`);

  function connect() {
    clientBuffer = Buffer.alloc(0); // a line cut off when the last connection ended
    const socket = (primarySocket = net.createConnection(TCP_PORT, "127.0.0.1", () => {
      process.stderr.write(`Connected to primary MCP server on :${TCP_PORT}\n`);
    }));
    // The handshake goes first: a tool request may be written while the
    // socket is still connecting, and writes go out in order.
    socket.write(JSON.stringify({ type: "client_hello" }) + "\n");
    // Without an answer, whatever has the port isn't a primary: calls would
    // wait their full minute for nothing.
    let acked = false, unanswered = false;
    const ackTimer = setTimeout(() => {
      unanswered = true;
      if (!foreignPortNoted) {
        foreignPortNoted = true;
        process.stderr.write(`Port ${TCP_PORT} is in use by a program that isn't this MCP server.\n`);
      }
      socket.destroy();
    }, CLIENT_ACK_MS);

    primarySocket.on("data", (chunk) => {
      clientBuffer = Buffer.concat([clientBuffer, chunk]);
      let idx;
      while ((idx = clientBuffer.indexOf(10)) !== -1) {
        const line = clientBuffer.subarray(0, idx).toString("utf-8").trim();
        clientBuffer = clientBuffer.subarray(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.type === "client_ack") {
            acked = true;
            clearTimeout(ackTimer);
            continue;
          }
          if (msg.type === "error") {
            process.stderr.write(`Primary server error: ${msg.error}\n`);
            continue;
          }
          if (msg.type === "headless_changed") {
            headlessChanged(msg);
            continue;
          }
          // Tool response routed back from primary
          if ((msg.type === "tool_response" || msg.type === "tool_error") && msg.id && pendingRequests.has(msg.id)) {
            const { resolve, reject, timer } = pendingRequests.get(msg.id);
            clearTimeout(timer);
            pendingRequests.delete(msg.id);
            if (msg.type === "tool_error") {
              reject(new Error(msg.error || "Tool execution failed"));
            } else {
              resolve(msg.result);
            }
          }
        } catch {}
      }
    });

    primarySocket.on("error", (err) => {
      process.stderr.write(`Client connection error: ${err.message}\n`);
    });

    primarySocket.on("close", () => {
      clearTimeout(ackTimer);
      primarySocket = null;
      // Primary died, reject pending requests
      const why = unanswered && !acked
        ? `Port ${TCP_PORT} is in use by a program that isn't this MCP server, so the call wasn't made (and the browser extension can't connect either). Close that program and try again.`
        : `Primary MCP server disconnected. ${UNKNOWN_OUTCOME}`;
      for (const [, { reject, timer }] of pendingRequests) {
        clearTimeout(timer);
        reject(new Error(why));
      }
      pendingRequests.clear();
      if (shuttingDown) return; // (it only waits for its headless Firefox to close)
      // Nobody else will open the port if the primary is gone for good, so
      // try to take it over; if another session got there first (or the
      // primary is back), connect to that one. The random delay keeps
      // several waiting sessions from all trying at the same moment.
      setTimeout(async () => {
        if (shuttingDown) return;
        if ((await listenAsPrimary()) === "listening") {
          process.stderr.write("The primary MCP server went away; this session took over.\n");
        } else {
          connect();
        }
      }, 1000 + Math.random() * 1000);
    });
  }

  connect();
}

// --- Startup: try primary, fall back to client ---

// Tries to own the port. Resolves "listening", "in-use", or the error.
function listenAsPrimary() {
  return new Promise((resolve) => {
    const onError = (err) => {
      tcpServer.removeListener("listening", onListening);
      resolve(err.code === "EADDRINUSE" ? "in-use" : err);
    };
    const onListening = () => {
      tcpServer.removeListener("error", onError);
      // From now on an error (e.g. too many open files on accept) is logged
      // instead of crashing the server every session goes through.
      if (!tcpServer.listenerCount("error")) {
        tcpServer.on("error", (err) => process.stderr.write(`Port ${TCP_PORT}: ${err.message}\n`));
      }
      mode = "primary";
      writePidfile();
      process.stderr.write(`Primary MCP server listening on :${TCP_PORT}\n`);
      resolve("listening");
    };
    tcpServer.once("error", onError);
    tcpServer.once("listening", onListening);
    tcpServer.listen(TCP_PORT, "127.0.0.1");
  });
}

async function start() {
  // Clean up stale pidfiles (but don't kill live servers), including the
  // name servers before 2.0.0 used.
  const pidfiles = [
    pidfilePath,
    path.join(os.tmpdir(), `open-claude-in-firefox-mcp-${TCP_PORT}.pid`),
  ];
  for (const pf of pidfiles) {
    try {
      const oldPid = parseInt(fs.readFileSync(pf, "utf-8").trim(), 10);
      if (oldPid && oldPid !== process.pid) {
        try {
          process.kill(oldPid, 0); // Check if alive
          // It's alive. DON'T kill it. We'll run as client instead.
        } catch {
          // Dead process, clean up pidfile
          try { fs.unlinkSync(pf); } catch {}
        }
      }
    } catch {}
  }

  const outcome = await listenAsPrimary();
  if (outcome === "in-use") {
    // Port taken by another live session. Run as client.
    startClientMode();
  } else if (outcome !== "listening") {
    process.stderr.write(`TCP server error: ${outcome.message}\n`);
    process.exit(1);
  }
}

await start();

// --- Helper to wrap tool results for MCP ---

// Results that need the user's answer in the conversation, or say the user
// said no (an upload, a handover): a batch stops at them (see runBatch).
const batchStops = new WeakSet();
const stopsBatch = (result) => {
  batchStops.add(result);
  return result;
};

function textResult(text) {
  return { content: [{ type: "text", text }] };
}

function imageResult(base64, mimeType = "image/png") {
  return { content: [{ type: "image", data: base64, mimeType }] };
}

function mixedResult(parts) {
  return { content: parts };
}

// extra is the SDK's request context: its signal aborts when the user
// cancels the call. A failure is marked as an error for Claude.
// A call that may take minutes says it's still going every few seconds
// (progress notifications), for an app that gives up on a quiet call. In a
// batch, the batch reports it (see runBatch).
const PROGRESS_EVERY_MS = 10000;

function keepReporting(timeoutMs, extra) {
  if (timeoutMs <= TOOL_TIMEOUT_MS) return () => {};
  const started = Date.now();
  const token = extra?._meta?.progressToken;
  const report = extra?.reportProgress ?? (token === undefined ? null : (fraction, message) => {
    extra.sendNotification({
      method: "notifications/progress",
      params: { progressToken: token, progress: Math.round(fraction * 1000) / 10, total: 100, message },
    }).catch(() => {});
  });
  if (!report) return () => {};
  const timer = setInterval(() => {
    const elapsed = Date.now() - started;
    report(Math.min(0.99, elapsed / timeoutMs), `Still waiting (${Math.round(elapsed / 1000)} s)`);
  }, PROGRESS_EVERY_MS);
  return () => clearInterval(timer);
}

async function callTool(toolName, args, extra) {
  const timeoutMs = callTimeoutFor(toolName, args);
  const stopReporting = keepReporting(timeoutMs, extra);
  try {
    const result = await sendToExtension(toolName, args, extra?.signal, timeoutMs);
    if (typeof result === "string") return textResult(result);
    if (result && result.content) return result;
    // (A handler that returned nothing: JSON leaves the result out.)
    if (result === undefined) return textResult("Done.");
    return textResult(JSON.stringify(result, null, 2));
  } catch (err) {
    return { ...textResult(`Error: ${err.message}`), isError: true };
  } finally {
    stopReporting();
  }
}

// Moving shared tabs into Claude's window takes the user's yes. Claude Code
// and Claude Desktop can ask it themselves (MCP elicitation): the question
// comes from this server and the answer from the user, not from the model.
// Apps without that ask Claude to get the answer in the conversation.
const HANDOVER_ANSWER_TIMEOUT_MS = 5 * 60 * 1000;
// Tabs whose handover was sent to the conversation because the app has no
// prompt or its prompt failed, with when: a retry with confirmed: true is
// honored for these, for a while. An answer in the app's own prompt, either
// way, cancels it, so a "no" there can't be overridden afterwards.
const HANDOVER_CONVERSATION_WINDOW_MS = 10 * 60 * 1000;
const handoverAskedInConversation = new Map(); // tabId -> time asked

// extra: the call's context; its signal aborts when the user cancels the
// call, and then nothing is moved, not even on a later "yes".
async function requestHandover({ tabIds, reason, confirmed }, extra) {
  let ids = [...new Set(tabIds)];
  const signal = extra?.signal;
  const cancelled = () => ({ ...textResult("Cancelled; the tabs weren't moved."), isError: true });

  // Check the tabs are shared before asking anything, and name them in the
  // question. (If the extension can't answer, tabs_handover reports it.)
  let described = ids.map((id) => `tab ${id}`);
  try {
    const context = await sendToExtension("tabs_context_mcp", {}, signal);
    // The first line is JSON, unless there are no tabs at all (no group,
    // nothing shared): then nothing is shared either.
    const firstLine = context.content[0].text.split("\n")[0];
    const { availableTabs = [], reopened = {} } = firstLine.startsWith("{") ? JSON.parse(firstLine) : {};
    // A tab another add-on reopened goes by its new id (see the extension).
    ids = [...new Set(ids.map((id) => reopened[id] ?? id))];
    const shared = availableTabs.filter((t) => t.sharedByUser);
    const notShared = ids.filter((id) => !shared.some((t) => t.tabId === id));
    if (notShared.length) {
      return {
        ...textResult(`Only tabs the user shared with you can be handed over; not shared: ${notShared.join(", ")}. Use tabs_context_mcp to see them.`),
        isError: true,
      };
    }
    described = ids.map((id) => namePage(shared.find((t) => t.tabId === id)));
  } catch {}

  const askedInConversation = ids.every(
    (id) => Date.now() - (handoverAskedInConversation.get(id) ?? -Infinity) < HANDOVER_CONVERSATION_WINDOW_MS
  );
  if (signal?.aborted) return cancelled();
  if (confirmed && askedInConversation) {
    for (const id of ids) handoverAskedInConversation.delete(id);
    return callTool("tabs_handover", { tabIds: ids }, extra);
  }
  const askInConversation = (why) => {
    for (const id of ids) handoverAskedInConversation.set(id, Date.now());
    return stopsBatch(textResult(
      `${why} Ask the user in the conversation whether to move these tabs out of their window into Claude's own window. If they agree, call tabs_request_handover again with confirmed: true.`
    ));
  };

  if (!canShowForm()) {
    return askInConversation("This app can't show a confirmation prompt.");
  }

  let answer;
  try {
    answer = await server.server.elicitInput(
      {
        message:
          `Claude wants to move ${ids.length === 1 ? "a tab" : `${ids.length} tabs`} you shared out of your window, into Claude's own window and its "Claude" tab group:\n` +
          described.map((d) => `• ${d}`).join("\n") +
          (reason ? `\n\nClaude says: ${reason}` : "") +
          "\n\nYou can take a tab back by dragging it out of the group.",
        requestedSchema: {
          type: "object",
          properties: {
            move: { type: "boolean", title: "Move them to Claude's window", default: true },
          },
          required: ["move"],
        },
      },
      { timeout: HANDOVER_ANSWER_TIMEOUT_MS, signal }
    );
  } catch (err) {
    if (signal?.aborted) return cancelled();
    return askInConversation(`The app's confirmation prompt didn't work (${err.message}).`);
  }
  for (const id of ids) handoverAskedInConversation.delete(id); // answered in the prompt
  if (signal?.aborted) return cancelled();
  if (answer.action !== "accept" || !answer.content?.move) {
    return stopsBatch(textResult("The user chose to keep the tabs where they are. They're still shared with you."));
  }
  return callTool("tabs_handover", { tabIds: ids }, extra);
}

// A tab's title and URL, for a question to the user, or null.
async function describeTab(tabId, signal) {
  try {
    const context = await sendToExtension("tabs_context_mcp", {}, signal);
    const firstLine = context.content[0].text.split("\n")[0];
    const { availableTabs = [] } = firstLine.startsWith("{") ? JSON.parse(firstLine) : {};
    const tab = availableTabs.find((t) => t.tabId === tabId);
    return tab ? { title: tab.title, url: tab.url } : null;
  } catch {
    return null;
  }
}

// Whether the app can show a prompt with a form (elicitation): one that
// says `elicitation: {}` can (the MCP specification's older form), as can
// one that says `form`; one that can only open web addresses can't.
function canShowForm() {
  const elicitation = server.server.getClientCapabilities()?.elicitation;
  return Boolean(elicitation && (elicitation.form || !elicitation.url));
}

// How a tab is named in a prompt: by its site, which the page can't choose,
// then its title, which it can. The title is shortened and loses quotes and
// brackets, so it can't pass for an address or more of the prompt.
function namePage(tab) {
  let site = tab.url;
  try {
    const origin = new URL(tab.url).origin;
    if (origin !== "null") site = origin;
  } catch {}
  const title = String(tab.title || "").replace(/["'`“”‘’()[\]{}<>]/g, "").replace(/\s+/g, " ").trim();
  if (!title) return site;
  return `${site} (page title: ${title.length > 60 ? `${title.slice(0, 60)}…` : title})`;
}

// --- Uploading local files ---
// file_upload reads files on this computer and puts them into a page, which
// sends them to a website: the user says yes to each upload first, in the
// app's own prompt as for a handover (or in the conversation, where the app
// has no prompt). The files go to the extension as data, which gives them to
// the page's file input.
const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
const uploadsAskedInConversation = new Map(); // what was asked -> { at, stats } (when, and the files then)
const MIME_TYPES = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".svg": "image/svg+xml", ".bmp": "image/bmp", ".ico": "image/x-icon", ".avif": "image/avif",
  ".pdf": "application/pdf", ".txt": "text/plain", ".csv": "text/csv", ".json": "application/json",
  ".html": "text/html", ".htm": "text/html", ".xml": "application/xml", ".md": "text/markdown",
  ".zip": "application/zip", ".doc": "application/msword", ".xls": "application/vnd.ms-excel",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".mp4": "video/mp4", ".webm": "video/webm",
};

// A path on this computer, not on a network share: opening \\host\share
// (or //host/share) would connect to that host, and on Windows send it the
// user's credentials, before the user was even asked.
function isNetworkPath(file) {
  return /^[\\/]{2}/.test(file);
}

// Reads a file for an upload, checked again now (it may have changed while
// the user was asked): still a regular file, and within the limit.
// `agreed`: the file's stat when the user was asked. What's read must still
// be that file: not a link put in its place since, which could lead to
// another file or a network share.
async function readUpload(file, limit, agreed) {
  if ((await fs.promises.lstat(file)).isSymbolicLink()) throw new Error(`${file} was replaced by a link.`);
  const handle = await fs.promises.open(file, "r");
  try {
    // (bigint: an NTFS file id doesn't fit in a plain number.)
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) throw new Error(`${file} isn't a file anymore.`);
    if (stat.dev !== agreed.dev || stat.ino !== agreed.ino) throw new Error(`${file} was replaced by another file.`);
    const size = Number(stat.size);
    if (size > limit) throw new Error(`${file} has grown past the upload limit.`);
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buffer, 0, size, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

// Dialogs the page showed are reported after the file input check's answer
// (see addNote in the extension): they go with whatever the call ends with.
async function requestFileUpload(args, extra) {
  const seen = { dialogs: "" };
  const result = await askToUpload(args, extra, seen);
  if (!seen.dialogs || !Array.isArray(result?.content)) return result;
  const last = result.content.at(-1);
  const content = last?.type === "text"
    ? [...result.content.slice(0, -1), { ...last, text: `${last.text.replace(/\n+$/, "")}\n\n${seen.dialogs}` }]
    : [...result.content, { type: "text", text: seen.dialogs }];
  const withDialogs = { ...result, content };
  return batchStops.has(result) ? stopsBatch(withDialogs) : withDialogs;
}

async function askToUpload({ paths, ref, tabId, confirmed }, extra, seen) {
  const signal = extra?.signal;
  const failed = (text) => ({ ...textResult(`Error: ${text}`), isError: true });
  // What's shown to the user and read is where a path really leads: not a
  // harmless-looking name that links to another file.
  const files = [];
  const stats = new Map(); // file -> its stat now
  let total = 0;
  for (const given of new Set(paths)) {
    if (!path.isAbsolute(given)) return failed(`"${given}" isn't an absolute path.`);
    if (isNetworkPath(given)) return failed(`${given} is on a network share; only files on this computer can be uploaded.`);
    let file;
    let stat;
    try {
      file = await fs.promises.realpath(given);
      if (isNetworkPath(file)) return failed(`${given} leads to a network share; only files on this computer can be uploaded.`);
      stat = await fs.promises.stat(file, { bigint: true });
    } catch {
      return failed(`${given} doesn't exist, or can't be read.`);
    }
    if (!stat.isFile()) return failed(`${given} isn't a file.`);
    if (files.includes(file)) continue;
    files.push(file);
    stats.set(file, stat);
    total += Number(stat.size);
  }
  if (total > UPLOAD_MAX_BYTES) {
    return failed(`The files come to ${Math.ceil(total / 1048576)} MB; at most ${UPLOAD_MAX_BYTES / 1048576} MB go in one call.`);
  }

  // Not a file input (or one that takes a single file): said before the user
  // is asked, not after they agreed. The answer also says which site the
  // input belongs to: it can be in a frame from another site than the tab's.
  const checked = await callTool("upload_files", { tabId, ref, check: true, count: files.length }, extra);
  if (checked.isError) return checked;
  // Without that answer the user can't be told where the files would go.
  let frameOrigin = null;
  let checkedTab = tabId; // the tab the check ran in: another, if this one was reopened
  const [answerLine, ...after] = (checked.content?.[0]?.text || "{}").split("\n");
  seen.dialogs = after.join("\n").trim();
  try {
    const answer = JSON.parse(answerLine);
    if (answer.ok !== true) throw new Error();
    frameOrigin = answer.origin || null;
    if (Number.isInteger(answer.tabId)) checkedTab = answer.tabId;
  } catch {
    return failed("The file input couldn't be checked; nothing was uploaded. Try again.");
  }

  const tab = await describeTab(checkedTab, signal);
  let page = tab ? namePage(tab) : `tab ${checkedTab}`;
  let tabOrigin = null;
  try {
    tabOrigin = tab && new URL(tab.url).origin;
  } catch {}
  if (frameOrigin && frameOrigin !== tabOrigin) page = `a frame from ${frameOrigin} on ${page}`;
  // (Its tab IDs are its own.)
  const isHeadless = Boolean(inHeadless.getStore());
  if (isHeadless) page = `${page}, in the headless Firefox`;
  const asked = JSON.stringify([isHeadless, tabId, ref, files]);
  const earlier = uploadsAskedInConversation.get(asked);
  const askedInConversation = Date.now() - (earlier?.at ?? -Infinity) < HANDOVER_CONVERSATION_WINDOW_MS;
  if (signal?.aborted) return failed("Cancelled; nothing was uploaded.");
  // `agreed`: the files as they were when the user was asked.
  const upload = async (agreed) => {
    const data = [];
    try {
      let left = UPLOAD_MAX_BYTES;
      for (const file of files) {
        const bytes = await readUpload(file, left, agreed.get(file));
        left -= bytes.length;
        data.push({
          name: path.basename(file),
          type: MIME_TYPES[path.extname(file).toLowerCase()] || "application/octet-stream",
          data: bytes.toString("base64"),
        });
      }
    } catch (err) {
      return failed(`${err.message} Nothing was uploaded.`);
    }
    if (signal?.aborted) return failed("Cancelled; nothing was uploaded.");
    return callTool("upload_files", { tabId, ref, files: data }, extra);
  };
  if (confirmed && askedInConversation) {
    uploadsAskedInConversation.delete(asked);
    return upload(earlier.stats);
  }
  // Asked in the conversation only where the app can't show a prompt. Where
  // it can, a prompt that fails or isn't answered in time means no:
  // otherwise Claude could go on to confirm the upload itself.
  if (!canShowForm()) {
    uploadsAskedInConversation.set(asked, { at: Date.now(), stats });
    return stopsBatch(textResult(
      `This app can't show a confirmation prompt. Ask the user in the conversation whether to upload ${files.join(", ")} to ${page}. If they agree, call file_upload again with the same arguments and confirmed: true${isHeadless ? ", as the only call of headless_browser's run" : ""}.`
    ));
  }
  let answer;
  try {
    answer = await server.server.elicitInput(
      {
        message:
          `Claude wants to upload ${files.length === 1 ? "a file" : `${files.length} files`} from this computer to ${page}:\n` +
          files.map((file) => `• ${file}`).join("\n") +
          "\n\nThe page can send them anywhere, like any file you upload yourself.",
        requestedSchema: {
          type: "object",
          properties: { upload: { type: "boolean", title: "Upload them", default: false } },
          required: ["upload"],
        },
      },
      { timeout: HANDOVER_ANSWER_TIMEOUT_MS, signal }
    );
  } catch (err) {
    if (signal?.aborted) return failed("Cancelled; nothing was uploaded.");
    return failed(`The confirmation prompt didn't get an answer (${err.message}), so nothing was uploaded.`);
  }
  if (signal?.aborted) return failed("Cancelled; nothing was uploaded.");
  if (answer.action !== "accept") return stopsBatch(textResult("The user chose not to upload the files."));
  if (!answer.content?.upload) {
    return stopsBatch(textResult('The user answered the prompt without ticking "Upload them", so nothing was uploaded.'));
  }
  return upload(stats);
}

// tabs_close_mcp with several tabs: one at a time, then one list of the tabs.
async function closeTabs({ tabId, tabIds }, extra) {
  const ids = [...new Set([...(tabIds || []), ...(tabId === undefined ? [] : [tabId])])];
  if (!ids.length) return { ...textResult("Error: give tabId or tabIds."), isError: true };
  if (ids.length === 1) return callTool("tabs_close_mcp", { tabId: ids[0] }, extra);
  const closed = [];
  const problems = [];
  for (const id of ids) {
    const result = await callTool("tabs_close_mcp", { tabId: id }, extra);
    if (result.isError) problems.push(`Tab ${id}: ${result.content?.[0]?.text?.replace(/^Error: /, "")}`);
    else closed.push(id);
  }
  const context = await callTool("tabs_context_mcp", {}, extra);
  const summary = [
    closed.length ? `Closed tabs ${closed.join(", ")}.` : "No tab was closed.",
    ...problems,
  ].join("\n");
  return {
    content: [{ type: "text", text: `${summary}\n\n${context.content?.[0]?.text ?? ""}` }, ...(context.content || []).slice(1)],
    ...(closed.length ? {} : { isError: true }),
  };
}

// browser_batch: several tool calls in one, one after another, each as if
// Claude had made it, until one fails. A progress notification after each
// keeps an app that waits by progress from giving up on a long batch.
const BATCH_MAX = 25;

// inHeadlessFirefox: for headless_browser's "run".
async function runBatch({ actions }, extra, { inHeadlessFirefox = false } = {}) {
  const content = [];
  const stop = (text) => ({ content: [...content, { type: "text", text }], isError: true });
  if (actions.length > BATCH_MAX) return stop(`Error: at most ${BATCH_MAX} calls in a batch; this one has ${actions.length}.`);
  for (let i = 0; i < actions.length; i++) {
    const { name, input } = actions[i];
    const label = `[${inHeadlessFirefox ? "headless " : ""}${i + 1}/${actions.length}] ${name}${name === "computer" && input?.action ? ` ${input.action}` : ""}`;
    const left = actions.length - i - 1;
    const unrun = left ? ` The other ${left} weren't run.` : "";
    if (extra?.signal?.aborted) return stop(`${label}: not run, the batch was cancelled.${unrun}`);
    if (name === "headless_browser") return stop(`${label}: not run: call headless_browser on its own.${unrun}`);
    if (inHeadlessFirefox && Object.hasOwn(NOT_IN_HEADLESS, name)) return stop(`${label}: not run: ${NOT_IN_HEADLESS[name]}${unrun}`);
    const tool = name === "browser_batch" ? null : toolRegistry.get(name);
    if (!tool) {
      return stop(`${label}: ${name === "browser_batch" ? "a batch can't contain another batch" : "there's no tool by that name"}.${unrun}`);
    }
    // A yes the user gave in the conversation comes between calls, never
    // within one batch.
    if (input?.confirmed === true && (name === "file_upload" || name === "tabs_request_handover") && !(inHeadlessFirefox && actions.length === 1)) {
      return stop(`${label}: not run: confirmed: true is for after the user agreed in the conversation, so call ${name} ${inHeadlessFirefox ? "as the only call of a run" : "on its own, not in a batch"}.${unrun}`);
    }
    const args = { ...(input || {}) };
    coerceArgs(args);
    const parsed = tool.schema.safeParse(args);
    if (!parsed.success) {
      const why = parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ");
      return stop(`${label}: invalid arguments (${why}).${unrun}`);
    }
    const token = extra?._meta?.progressToken;
    // (A call that waits reports between this call's place and the next's.)
    const reportProgress = token === undefined ? undefined : (fraction, message) => {
      extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: i + fraction, total: actions.length, message } }).catch(() => {});
    };
    let result;
    try {
      result = await tool.handler(parsed.data, { ...extra, reportProgress });
    } catch (err) {
      result = { ...textResult(`Error: ${err.message}`), isError: true };
    }
    const items = result?.content || [];
    const first = items[0]?.type === "text" ? items[0] : null;
    content.push({ type: "text", text: first ? `${label}\n${first.text}` : label }, ...(first ? items.slice(1) : items));
    if (result?.isError) return stop(`Stopped: call ${i + 1} failed.${unrun}`);
    if (batchStops.has(result)) return stop(`Stopped: call ${i + 1} needs the user's answer, or the user said no.${unrun}`);
    if (token !== undefined) {
      extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: i + 1, total: actions.length } }).catch(() => {});
    }
  }
  return { content };
}

// --- Headless browsing ---
// A second Firefox without a window, for this Claude session alone (see
// headless.js). The user switches the feature on in the extension's
// settings, off by default. Starting one takes their yes, asked in this
// session: for this time, for the session, for good, or left to the Claude
// app's own permissions. The first time, they're also asked which profile
// it should have.
const HEADLESS_IDLE_MS = 30 * 60000; // then it's closed: nobody sees it running
let headlessStarting = false; // (or the user is being asked)
let headlessAllowed = false; // "This session"
let headlessOffAt = 0; // when the user last switched the feature off
let headlessEnded = ""; // why the last one closed, if Claude didn't close it
let headlessIdleTimer = null;
const headlessAskedInConversation = new Map(); // question -> when

const HEADLESS_OFF =
  "Headless browsing is switched off, as it is by default, and only the user can switch it on: in Firefox, the extension's toolbar button → Settings → Headless browsing. Tell them if it would help; otherwise do the work in the normal Firefox tabs.";

// Tools that need the user, or their Firefox.
const NOT_IN_HEADLESS = {
  request_user_action: "the user can't see or use the headless Firefox. Do this step in their Firefox, with the normal tools.",
  tabs_request_access: "the user has no tabs in the headless Firefox.",
  tabs_request_handover: "the user has no tabs in the headless Firefox.",
  tabs_release: "the user has no tabs in the headless Firefox.",
  set_tab_focus: "the headless Firefox has no window to show. Open the page in the user's Firefox, with the normal tools.",
  record_profile: "recorded profiles are in the user's Firefox. Play them there, with the normal tools.",
};

const HEADLESS_QUESTIONS = {
  profile: {
    title: "Profile",
    message: "Setting up headless browsing: which profile should the headless Firefox have? It never uses your own Firefox's. You can change this later by asking Claude.",
    choices: {
      empty: "Empty each time (no logins, nothing remembered)",
      kept: "Its own, kept (remembers sites you sign in to there)",
    },
  },
  permission: {
    title: "Allow it",
    message: "Claude wants to start a headless Firefox: a second one without a window, which you won't see working. The sites you blocked are blocked there too.\n\nWith \"Let the Claude app's permissions decide\", this question isn't asked again: if the app is set to skip its own permission questions, nobody asks you.",
    choices: {
      once: "This time only",
      session: "This session",
      always: "Always allow",
      auto: "Let the Claude app's permissions decide",
      no: "Don't allow",
    },
  },
};

// Asks the user one of those questions in the session: { choice }, or
// { result } for Claude when there's none. In the app's own prompt; only an
// app without one has Claude ask, and a prompt that fails is a no.
async function askHeadless(question, { action, reason, confirmed, ...given }, signal) {
  const { title, message, choices } = HEADLESS_QUESTIONS[question];
  const says = question === "permission" && reason ? `\n\nClaude says: ${reason}` : "";
  if (!canShowForm()) {
    const askedAt = headlessAskedInConversation.get(question) ?? -Infinity;
    if (confirmed && given[question] && Date.now() - askedAt < HANDOVER_CONVERSATION_WINDOW_MS) {
      headlessAskedInConversation.delete(question);
      return { choice: given[question] };
    }
    headlessAskedInConversation.set(question, Date.now());
    const options = Object.entries(choices).map(([value, label]) => `• ${label}${value === "no" ? "" : ` (${question}: "${value}")`}`).join("\n");
    // (Claude Code's question dialog takes four choices; this has five.)
    const split = question === "permission"
      ? `\n\nIf you ask with a dialog that can't show all ${Object.keys(choices).length} choices at once, don't leave any out: ask two questions in it, first "Allow" or "${choices.no}", then, if allowed, for how long, with the other ${Object.keys(choices).length - 1}. "${choices.no}" in the first counts, whatever the second says.`
      : "";
    return { result: stopsBatch(textResult(
      `This app can't show a prompt, so ask the user in the conversation, with every choice, and don't choose for them:\n\n${message}${says}\n${options}${split}\n\nThen call headless_browser again with action "${action}", ${question} set to what they chose, and confirmed: true.${question === "permission" ? " If they don't allow it, don't call it again." : ""}`
    )) };
  }
  let answer;
  try {
    answer = await server.server.elicitInput(
      {
        message: message + says,
        requestedSchema: {
          type: "object",
          properties: { [question]: { type: "string", title, enum: Object.values(choices) } },
          required: [question],
        },
      },
      { timeout: HANDOVER_ANSWER_TIMEOUT_MS, signal }
    );
  } catch (err) {
    if (signal?.aborted) throw new Error("Cancelled.");
    throw new Error(`the prompt didn't get an answer (${err.message}), which counts as a no.`);
  }
  if (signal?.aborted) throw new Error("Cancelled.");
  const choice = answer.action === "accept" && Object.keys(choices).find((key) => choices[key] === answer.content?.[question]);
  if (!choice || choice === "no") {
    return { result: stopsBatch(textResult(question === "permission"
      ? "The user didn't allow a headless Firefox. Do the work in the normal Firefox tabs, or ask them how to go on."
      : "The user didn't choose a profile, so headless browsing isn't set up and nothing was started.")) };
  }
  return { choice };
}

// One of the extension's own answers for this feature.
async function askExtension(tool, args, signal) {
  const result = await sendToExtension(tool, args, signal);
  if (result?.isError) throw new Error(result.content[0].text.replace(/^Error: /, ""));
  return result.content[0];
}

async function headlessState(signal) {
  try {
    return await askExtension("headless_state", {}, signal);
  } catch (err) {
    if (/^Unknown tool/.test(err.message)) throw new Error("the extension in Firefox is older than this server and has no headless browsing. The user has to update it.");
    throw err;
  }
}

// The user changed the switch or the blocked sites.
function headlessChanged({ on, blockedSites }) {
  if (on !== true) {
    headlessAllowed = false;
    headlessOffAt = Date.now();
    closeHeadless("the user switched headless browsing off");
  } else {
    headless?.blockSites(blockedSites);
  }
}

async function closeHeadless(why = "") {
  const closing = headless;
  headless = null;
  headlessEnded = why;
  clearTimeout(headlessIdleTimer);
  await closing?.stop(why).catch((err) => process.stderr.write(`Closing the headless Firefox: ${err.message}\n`));
}

function headlessUsed() {
  clearTimeout(headlessIdleTimer);
  headlessIdleTimer = setTimeout(() => closeHeadless(`it wasn't used for ${HEADLESS_IDLE_MS / 60000} minutes`), HEADLESS_IDLE_MS);
  headlessIdleTimer.unref();
}

const profileText = (kept) => (kept ? "its own profile, which is kept" : "an empty profile, deleted when it closes");

async function headlessBrowser(args, extra) {
  const signal = extra?.signal;
  try {
    switch (args.action) {
      case "run": return await runHeadless(args, extra);
      case "close": {
        if (!headless) return textResult("The headless Firefox isn't running.");
        await closeHeadless();
        return textResult("Closed the headless Firefox.");
      }
      case "status": {
        const state = await headlessState(signal);
        if (!state.on) return textResult(HEADLESS_OFF);
        return textResult([
          "Headless browsing is switched on.",
          headless ? `It's running, with ${profileText(headless.kept)}.` : `It isn't running${headlessEnded ? `: ${headlessEnded}` : ""}.`,
          state.profile ? `Set up to use ${profileText(state.profile === "kept")}.` : "Not set up yet: the user is asked which profile to use at the first start.",
          state.permission === "always" ? "The user always allows starting it."
            : state.permission === "auto" ? "The user leaves starting it to this app's permissions."
              : headlessAllowed ? "The user allows starting it in this session." : "Starting it asks the user.",
        ].join("\n"));
      }
      case "setup":
      case "sign_in":
      case "start": {
        if (headlessStarting) throw new Error("another call is already starting it, or waiting for the user's answer.");
        headlessStarting = true;
        try {
          return await prepareHeadless(args, signal);
        } finally {
          headlessStarting = false;
        }
      }
    }
  } catch (err) {
    return { ...textResult(`Error: ${err.message}`), isError: true };
  }
}

async function prepareHeadless(args, signal) {
  const { action } = args;
  if (action === "start" && headless) {
    return textResult(`The headless Firefox is already running, with ${profileText(headless.kept)}. Use action "run".`);
  }
  const began = Date.now();
  const state = await headlessState(signal);
  if (!state.on) return { ...textResult(`Error: ${HEADLESS_OFF}`), isError: true };

  let { profile } = state;
  if (!profile || action === "setup") {
    const { choice, result } = await askHeadless("profile", args, signal);
    if (result) return result;
    profile = choice;
    await askExtension("headless_remember", { profile }, signal);
  }
  if (action === "setup") {
    return textResult(`The headless Firefox will use ${profileText(profile === "kept")}${headless ? ", from its next start on" : ""}.${profile === "kept" ? " To sign in to sites there, the user can ask you for action \"sign_in\"." : ""}`);
  }
  const firefox = findFirefox(readConfig().firefox);
  if (action === "sign_in") {
    if (profile !== "kept") throw new Error("the headless Firefox has an empty profile each time, so signing in wouldn't last. If the user wants that, use action \"setup\" first.");
    if (headless?.kept) throw new Error("the headless Firefox is running with that profile. Close it first.");
    await openToSignIn(firefox);
    return textResult("Opened a Firefox window with the headless Firefox's profile. Ask the user to sign in there to the sites they want, then close that window: until then, the headless Firefox can't start. You have no access to that window.");
  }

  if (profile === "kept" && keptProfileInUse() === "sign-in") {
    throw new Error("the Firefox window for signing in is still open, and only one Firefox can use that profile at a time. Ask the user to close it when they're done.");
  }
  if (!state.permission && !headlessAllowed) {
    const { choice, result } = await askHeadless("permission", args, signal);
    if (result) return result;
    if (choice === "session") headlessAllowed = true;
    if (choice === "always" || choice === "auto") await askExtension("headless_remember", { permission: choice }, signal);
  }
  const { files } = await askExtension("headless_files", {}, signal);
  const browser = await startHeadless({
    firefox, kept: profile === "kept", files, userScripts: state.userScripts,
    settings: { blockedSites: state.blockedSites, config: state.config },
    version: SERVER_VERSION, unknownOutcome: UNKNOWN_OUTCOME, signal,
    onGone: (why) => {
      if (headless?.ended) closeHeadless(why);
    },
  });
  // What changed while it started: switched off, the session ending, a site
  // blocked.
  if (headlessOffAt >= began || shuttingDown) {
    await browser.stop();
    throw new Error(shuttingDown ? "this Claude session is closing." : HEADLESS_OFF);
  }
  if (browser.ended) throw new Error("the headless Firefox quit right after it started.");
  headless = browser;
  headlessEnded = "";
  headlessUsed();
  const now = await headlessState(signal).catch(() => null);
  if (now) browser.blockSites(now.blockedSites);
  const tabs = await inHeadless.run(browser, () => callTool("tabs_context_mcp", { createIfEmpty: true }, { signal }));
  return textResult(
    `The headless Firefox is running, with ${profileText(browser.kept)}. Work in it with action "run"; every other tool still works in the user's Firefox. Tab IDs there are its own: the same number is another tab in the user's Firefox. Downloads go to ${browser.downloads}. Close it with action "close" when you're done.\n\n${tabs.content?.[0]?.text ?? ""}`
  );
}

async function runHeadless({ actions }, extra) {
  if (!actions?.length) throw new Error("run needs actions, the calls to make.");
  if (!headless) {
    throw new Error(`the headless Firefox isn't running${headlessEnded ? `: ${headlessEnded}` : ""}. Start it with action "start"; its tabs from before are gone.`);
  }
  const browser = headless;
  clearTimeout(headlessIdleTimer);
  browser.runs = (browser.runs || 0) + 1; // (several can go on at once)
  try {
    return await inHeadless.run(browser, () => runBatch({ actions }, extra, { inHeadlessFirefox: true }));
  } finally {
    browser.runs--;
    if (headless === browser && !browser.runs) headlessUsed();
  }
}

// gif_creator's export with download: the GIF the extension made is written
// to the Downloads folder (without one, to a folder of the extension's own),
// under a name not taken yet, and the result says where instead of carrying
// the GIF.
const RECORDINGS_DIR = path.join(os.homedir(), ".config", "open-claude-in-fayarkitsune", "recordings");

function saveGif(result) {
  const image = result.content.find((item) => item.type === "image" && item.mimeType === "image/gif");
  if (!image) return result;
  const others = result.content.filter((item) => item !== image);
  const text = others.find((item) => item.type === "text")?.text || "";
  let stem = (/^Exported (.+)\.gif \(\d+ frames, /i.exec(text)?.[1] || `recording-${Date.now()}`).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_");
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(stem)) stem = `recording-${stem}`;
  const downloads = path.join(os.homedir(), "Downloads");
  const dir = fs.existsSync(downloads) ? downloads : RECORDINGS_DIR;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (let n = 0; ; n++) {
      const file = path.join(dir, n ? `${stem} (${n}).gif` : `${stem}.gif`);
      try {
        fs.writeFileSync(file, Buffer.from(image.data, "base64"), { flag: "wx", mode: 0o600 });
        return { ...result, content: [...others, { type: "text", text: `Saved to ${file}` }] };
      } catch (err) {
        if (err.code !== "EEXIST") fs.rmSync(file, { force: true }); // not half a GIF
        if (err.code !== "EEXIST" || n >= 100) throw err;
      }
    }
  } catch (err) {
    return { content: [...others, { type: "text", text: `Error: the GIF wasn't saved: ${err.message}` }], isError: true };
  }
}

// screenshot and zoom with save_to_disk: the images are written to a folder
// on this computer as well, and the result says where.
const SCREENSHOT_DIR = path.join(os.homedir(), ".config", "open-claude-in-fayarkitsune", "screenshots");

function saveImages(result) {
  const images = (result?.content || []).filter((item) => item.type === "image");
  if (result?.isError || !images.length) return result;
  const text = result.content.find((item) => item.type === "text")?.text || "";
  // Unique, so that pictures two sessions take in the same millisecond
  // don't land in one file.
  const id = `${/ID: (screenshot_\d+)/.exec(text)?.[1] ?? `zoom_${Date.now()}`}_${randomUUID().slice(0, 8)}`;
  let note;
  try {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true, mode: 0o700 });
    const saved = images.map((image, i) => {
      const file = path.join(SCREENSHOT_DIR, `${id}${i ? `_${i}` : ""}.${image.mimeType === "image/png" ? "png" : "jpg"}`);
      fs.writeFileSync(file, Buffer.from(image.data, "base64"), { flag: "wx", mode: 0o600 });
      return file;
    });
    note = `Saved to ${saved.join(", ")}`;
  } catch (err) {
    note = `Not saved to disk: ${err.message}`;
  }
  return { ...result, content: [...result.content, { type: "text", text: note }] };
}

// --- MCP Server and its tools ---

// Shown to Claude with the tools (MCP server instructions).
const SERVER_INSTRUCTIONS = [
  "Human-like input: when the user asks you to act like a human, e.g. for \"human input\", \"human behaviour\", \"like a real person\", \"humanize\", \"don't look like a bot\" or \"move the mouse naturally\", turn on the humanize setting before acting: set_config with key \"humanize\" and value true. Set it for the tab you work in (tabId), unless the user wants it everywhere or from now on (no tabId: it stays set until changed). humanize_speed sets the pace: \"fast\", \"natural\" (the default) or \"relaxed\".",
  "With humanize on, the mouse travels to each point along a curved path at a human pace, which the user sees as an orange cursor on the page, and keys come with a typing rhythm. So do the task the way a person would, with the computer tool: click fields and buttons, type, press keys and scroll, rather than setting values with form_input or javascript_tool, which skip the mouse and keyboard. Events are still synthetic (isTrusted is false). Set humanize back to null when the user no longer wants it.",
].join("\n\n");

const server = new McpServer(
  {
    name: "open-claude-in-fayarkitsune",
    version: SERVER_VERSION,
  },
  { instructions: SERVER_INSTRUCTIONS }
);

// Every tool by name, with its arguments' schema and its handler: browser_batch
// runs them as Claude would call them.
const toolRegistry = new Map();
{
  const register = server.tool.bind(server);
  server.tool = (name, description, schema, handler) => {
    toolRegistry.set(name, { schema: z.object(schema), handler });
    return register(name, description, schema, handler);
  };
}

// The first request a server sends has id 0, and the SDK's client ignores a
// cancellation for id 0 (it reads the id as missing). A ping takes that id, so
// that a handover prompt can always be withdrawn.
server.server.oninitialized = () => {
  server.server.ping().catch(() => {});
};

// Arguments some clients send as strings (arrays as JSON): made what the
// schemas take, before they're checked.
function coerceArgs(args) {
  // (Not an empty string: that would be tab 0.)
  if (typeof args.tabId === "string" && args.tabId.trim()) args.tabId = Number(args.tabId);
  for (const key of ["coordinate", "start_coordinate", "region"]) {
    if (typeof args[key] === "string") {
      try { args[key] = JSON.parse(args[key]); } catch {}
    }
  }
}

// Pre-validation arg coercion
{
  const origSetRequestHandler = server.server.setRequestHandler.bind(server.server);
  server.server.setRequestHandler = function(schema, handler) {
    return origSetRequestHandler(schema, async (request, extra) => {
      // MCP lets a call leave arguments out; the schemas want an object.
      if (request?.method === "tools/call" && request.params && request.params.arguments == null) request.params.arguments = {};
      const args = request?.params?.arguments;
      if (args) coerceArgs(args);
      return handler(request, extra);
    });
  };
}
// 1. tabs_context_mcp
server.tool(
  "tabs_context_mcp",
  "Get context information about the current MCP tab group (the Firefox tab group named \"Claude\"). Returns all tab IDs inside the group if it exists, plus any of the user's own tabs they shared with you. The group survives Claude restarts, so tabs from an earlier conversation may still be there. CRITICAL: You must get the context at least once before using other browser automation tools so you know what tabs exist. Each new conversation should create its own new tab (using tabs_create_mcp) rather than reusing existing tabs, unless the user explicitly asks to use an existing tab.",
  { createIfEmpty: z.boolean().optional().describe("Creates a new MCP tab group if none exists, creates a new Window with a new tab group containing an empty tab (which can be used for this conversation). If a MCP tab group already exists, this parameter has no effect.") },
  async (args, extra) => callTool("tabs_context_mcp", args, extra)
);

// 2. tabs_create_mcp
server.tool(
  "tabs_create_mcp",
  "Creates a new empty tab in the MCP tab group. CRITICAL: You must get the context using tabs_context_mcp at least once before using other browser automation tools so you know what tabs exist.",
  {},
  async (args, extra) => callTool("tabs_create_mcp", args, extra)
);

server.tool(
  "tabs_close_mcp",
  "Close tabs in the MCP tab group, or tabs the user shared with you: they're removed from the browser. (Navigating a tab to about:blank doesn't close it.) To give a tab the user shared or handed over back to them, open, use tabs_release instead.",
  {
    tabId: z.number().optional().describe("ID of the tab to close. Must be a tab in the MCP tab group, or one the user shared."),
    tabIds: z.array(z.number()).optional().describe("Several tabs to close in one call, instead of tabId."),
  },
  async (args, extra) => closeTabs(args, extra)
);

server.tool(
  "set_tab_focus",
  "Show the user a tab: make it the selected tab in its window, and optionally bring that window in front of their other windows. No other tool needs this (screenshots and input work in tabs the user isn't looking at), so use it only when they should look: they asked to be shown something, you need them to decide or confirm something there, or you're done with what they're waiting to see. In a tab the user shared, this switches their window to it. Routine progress doesn't warrant it.",
  {
    tabId: z.number().describe("Tab to show. Must be a tab in the MCP tab group, or one the user shared."),
    focus_window: z.boolean().optional().describe("Also bring the window in front of the user's other windows, interrupting what they're doing. Default false: the tab is selected quietly, for when they next look."),
  },
  async (args, extra) => callTool("set_tab_focus", args, extra)
);

server.tool(
  "tabs_request_access",
  "Ask the user to share some of their own open tabs with you, e.g. a page they're logged in to. Firefox shows them a list of their tabs and they choose which to share; you only learn about the tabs they share. Waits up to 50 seconds for an answer. Shared tabs then work with every tool like tabs in the MCP tab group, and appear in tabs_context_mcp. The user can also share a tab themselves (right-click it → Share Tab with Claude).",
  {
    reason: z.string().optional().describe("One short sentence, shown to the user, on what you need the tab for."),
    query: z.string().optional().describe("Text that the wanted tab's title or URL contains (e.g. 'mail.google.com'). Matching tabs are listed first; the user still chooses."),
  },
  async (args, extra) => callTool("tabs_request_access", args, extra)
);

server.tool(
  "tabs_request_handover",
  "Ask the user to hand tabs they shared with you over to Claude: they move out of the user's window into the MCP tab group, in Claude's own window. Use it when you need a shared tab to yourself, e.g. to resize its window, or to work in it for a while without the user using it at the same time. Give it back with tabs_release when you're done. The user is asked to confirm in this app's own prompt; if the app can't show one, the result tells you to ask them in the conversation and call again with confirmed: true.",
  {
    tabIds: z.array(z.number()).min(1).describe("IDs of tabs the user shared with you."),
    reason: z.string().optional().describe("One short sentence, shown to the user, on why you need them in Claude's window."),
    confirmed: z.boolean().optional().describe("Only when this tool told you to ask in the conversation: true once the user agreed there."),
  },
  async (args, extra) => requestHandover(args, extra)
);

server.tool(
  "tabs_release",
  "Give a tab back to the user: one they shared with you, or one they handed over (it leaves the MCP tab group and goes back where it was in their window). It stays open, and you can't use it anymore. Not for tabs you opened: close those with tabs_close_mcp.",
  {
    tabId: z.number().describe("ID of a tab the user shared with you or handed over."),
  },
  async (args, extra) => callTool("tabs_release", args, extra)
);

server.tool(
  "handle_dialog",
  "Choose how the next JavaScript confirm() or prompt() on a page is answered. While you work in a tab, alerts are acknowledged, and confirm/prompt are cancelled unless you choose otherwise here. Each one is reported in the result of the tool call during which it opened. In a tab the user shared, this only holds while you're working there and for 15 seconds after; other dialogs are left for the user, and pause the page until they answer. Applies to the page currently loaded in the tab, not to frames inside it.",
  {
    tabId: z.number().describe("Tab ID of the page. Must be a tab in the current group, or one the user shared with you."),
    accept: z.boolean().describe("true to answer OK, false to answer Cancel."),
    promptText: z.string().optional().describe("For prompt(): the text to answer with when accept is true. Defaults to the prompt's default value."),
  },
  async (args, extra) => callTool("handle_dialog", args, extra)
);

// 3. navigate
server.tool(
  "navigate",
  'Navigate to a URL, or go forward/back in browser history. If you don\'t have a valid tab ID, use tabs_context_mcp first to get available tabs.',
  {
    url: z.string().describe('The URL to navigate to. Can be provided with or without protocol (defaults to https://). Use "forward" to go forward in history or "back" to go back in history.'),
    tabId: z.number().describe("Tab ID to navigate. Must be a tab in the current group, or one the user shared with you. Use tabs_context_mcp first if you don't have a valid tab ID."),
    wait: z.enum(["load", "networkidle"]).optional().describe('"load" (default): until the page has loaded. "networkidle": also until it has made no requests for half a second (at most 15 seconds more), for apps that load their content after the page.'),
  },
  async (args, extra) => callTool("navigate", args, extra)
);

// 4. computer
server.tool(
  "computer",
  "Use a mouse and keyboard to interact with a web browser, and take screenshots. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.\n* Whenever you intend to click on an element like an icon, you should consult a screenshot to determine the coordinates of the element before moving the cursor.\n* If you tried clicking on a program or link but it failed to load, even after waiting, try adjusting your click location so that the tip of the cursor visually falls on the element that you want to click.\n* Make sure to click any buttons, links, icons, etc with the cursor tip in the center of the element. Don't click boxes on their edges unless asked.",
  {
    action: z.enum([
      "left_click", "right_click", "double_click", "triple_click",
      "type", "screenshot", "wait", "scroll", "key",
      "left_click_drag", "zoom", "scroll_to", "hover"
    ]).describe('The action to perform:\n* `left_click`: Click the left mouse button at the specified coordinates.\n* `right_click`: Click the right mouse button at the specified coordinates to open context menus.\n* `double_click`: Double-click the left mouse button at the specified coordinates.\n* `triple_click`: Triple-click the left mouse button at the specified coordinates.\n* `type`: Type a string of text.\n* `screenshot`: Take a screenshot of the screen.\n* `wait`: Wait for a specified number of seconds.\n* `scroll`: Scroll up, down, left, or right at the specified coordinates.\n* `key`: Press a specific keyboard key.\n* `left_click_drag`: Drag from start_coordinate to coordinate.\n* `zoom`: Take a screenshot of a specific region for closer inspection.\n* `scroll_to`: Scroll an element into view using its element reference ID from read_page or find tools, or the page to a position (coordinate) in CSS pixels.\n* `hover`: Move the mouse cursor to the specified coordinates or element without clicking. Useful for tooltips and dropdown menus that listen for the mouse. CSS :hover styles don\'t change: only the real mouse can do that.'),
    tabId: z.number().describe("Tab ID to execute the action on. Must be a tab in the current group, or one the user shared with you. Use tabs_context_mcp first if you don't have a valid tab ID."),
    coordinate: z.array(z.number()).min(2).max(2).optional().describe("(x, y): The x (pixels from the left edge) and y (pixels from the top edge) coordinates, in the pixels of a screenshot of the tab (find's coordinates are too; ones computed with javascript_tool are not, when the screenshot says the viewport is larger than the image). Required for `left_click`, `right_click`, `double_click`, `triple_click`, `scroll` and `hover` unless `ref` is given. For `left_click_drag`, this is the end position."),
    duration: z.number().min(0).max(30).optional().describe("The number of seconds to wait. Required for `wait`. Maximum 30 seconds."),
    modifiers: z.string().optional().describe('Modifier keys for click actions. Supports: "ctrl", "shift", "alt", "cmd" (or "meta"), "win" (or "windows"). Can be combined with "+" (e.g., "ctrl+shift", "cmd+alt"). Optional.'),
    ref: z.string().optional().describe('Element reference ID from read_page or find tools (e.g., "ref_1", "ref_2"). For `scroll_to` (or give `coordinate`). Can be used as alternative to `coordinate` for clicks, `hover` and `scroll`.'),
    region: z.array(z.number()).min(4).max(4).optional().describe("(x0, y0, x1, y1): The rectangular region to capture for `zoom`. Coordinates define a rectangle from top-left (x0, y0) to bottom-right (x1, y1) in screenshot pixels from the viewport origin. Required for `zoom` action. Useful for inspecting small UI elements like icons, buttons, or text."),
    repeat: z.number().int().min(1).max(100).optional().describe("Number of times to repeat the key sequence. Only applicable for `key` action. Must be a positive integer between 1 and 100. Default is 1. Useful for navigation tasks like pressing arrow keys multiple times."),
    scroll_direction: z.enum(["up", "down", "left", "right"]).optional().describe("The direction to scroll. Required for `scroll`."),
    scroll_amount: z.number().min(1).max(10).optional().describe("The number of scroll wheel ticks. Optional for `scroll`, defaults to 3."),
    start_coordinate: z.array(z.number()).min(2).max(2).optional().describe("(x, y): The starting coordinates for `left_click_drag`."),
    text: z.string().optional().describe('The text to type (for `type` action) or the key(s) to press (for `key` action). For `key` action: Provide space-separated keys (e.g., "Backspace Backspace Delete"). Supports keyboard shortcuts using the platform\'s modifier key (use "cmd" on Mac, "ctrl" on Windows/Linux, e.g., "cmd+a" or "ctrl+a" for select all). Page shortcuts work; what Firefox itself does for a key, like copying, pasting or its own shortcuts, doesn\'t happen, and the result says so. Keys go to a frame after you click in it.'),
    if_changed: z.boolean().optional().describe("For `screenshot`: true to leave the image out when the tab looks exactly as in your last screenshot of it; the result then names that screenshot. Saves tokens when waiting for a page to change."),
    save_to_disk: z.boolean().optional().describe("For `screenshot` and `zoom`: true to also write the image to a file on this computer, under ~/.config/open-claude-in-fayarkitsune/screenshots/, and say where."),
  },
  async (args, extra) => {
    const result = await callTool("computer", args, extra);
    return args.save_to_disk && (args.action === "screenshot" || args.action === "zoom") ? saveImages(result) : result;
  }
);

server.tool(
  "browser_batch",
  "Run several browser tool calls in one round trip. Each item is {name, input}, where input is exactly what you'd pass to that tool on its own. They run one after another (not in parallel) and stop at the first error. Use it whenever you can predict two or more steps ahead, e.g. navigate, click a field, type, press Enter, take a screenshot. Screenshots and other images come back between the outputs; coordinates you give in a batch refer to the screenshot taken before it. Prompts for the user (file_upload, tabs_request_handover) still appear, and the batch stops when the user says no or has to be asked in the conversation. A batch can't contain another batch.",
  {
    actions: z.array(z.object({
      name: z.string().describe("Tool name (e.g. computer, navigate, find, tabs_create_mcp)."),
      input: z.record(z.string(), z.any()).optional().describe("That tool's input: the same as when calling it on its own (none for a tool that takes no arguments)."),
    })).min(1).max(BATCH_MAX).describe(`The calls, in order (at most ${BATCH_MAX}). Example: [{"name":"navigate","input":{"url":"https://example.com","tabId":123}},{"name":"computer","input":{"action":"left_click","coordinate":[100,200],"tabId":123}},{"name":"computer","input":{"action":"type","text":"hello","tabId":123}},{"name":"computer","input":{"action":"screenshot","tabId":123}}]`),
  },
  async (args, extra) => runBatch(args, extra)
);

// 5. find
server.tool(
  "find",
  'Find elements on the page, frames included, by words from their text, label, role or type (e.g., "search bar", "login button", "organic mango"). Results have every word that says which element it is, or the most of them, best first. Returns up to 20 matching elements with references that can be used with other tools. If more than 20 matches exist, you\'ll be notified to use a more specific query. If you don\'t have a valid tab ID, use tabs_context_mcp first to get available tabs.',
  {
    query: z.string().describe('A few words for what to find (e.g., "search bar", "add to cart button", "organic mango")'),
    tabId: z.number().describe("Tab ID to search in. Must be a tab in the current group, or one the user shared with you. Use tabs_context_mcp first if you don't have a valid tab ID."),
  },
  async (args, extra) => callTool("find", args, extra)
);

// 6. form_input
server.tool(
  "form_input",
  "Set values in form elements using element reference ID from the read_page tool. If the field can't take the value (no such option, a format it refuses, read-only), the result is an error and the field stays as it was. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.",
  {
    ref: z.string().describe('Element reference ID from the read_page tool (e.g., "ref_1", "ref_2")'),
    value: z.union([z.string(), z.boolean(), z.number()]).describe("The value to set. For checkboxes use boolean, for selects use option value or text, for other inputs use appropriate string/number"),
    tabId: z.number().describe("Tab ID to set form value in. Must be a tab in the current group, or one the user shared with you. Use tabs_context_mcp first if you don't have a valid tab ID."),
  },
  async (args, extra) => callTool("form_input", args, extra)
);

// 7. get_page_text
server.tool(
  "get_page_text",
  "Extract raw text content from the page, prioritizing article content, and from the frames on it. Ideal for reading articles, blog posts, or other text-heavy pages. Returns plain text without HTML formatting. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.",
  {
    tabId: z.number().describe("Tab ID to extract text from. Must be a tab in the current group, or one the user shared with you. Use tabs_context_mcp first if you don't have a valid tab ID."),
    scroll: z.boolean().optional().describe("true for pages that only show what's on screen and render the rest as you scroll (long documents in web apps, feeds, chat histories): the page is scrolled through from the top, a screen at a time (up to 60 screens, in the time a call has), the text gathered on the way, line by line, and the page scrolled back to where it was. A line that repeats is shown once. Without it, only what the page has rendered now is read."),
  },
  async (args, extra) => callTool("get_page_text", args, extra)
);

// 8. gif_creator
server.tool(
  "gif_creator",
  "Record what you do in the browser and export it as an animated GIF, with overlays: orange circles where you clicked, red arrows for drags, a label naming each action, a progress bar and a watermark. start_recording starts over; from then on each screenshot you take, and each action in a tab (a click, typing, keys, scrolling, a drag, a wait, navigating), adds a frame, up to 80. Take a screenshot right after starting, for the first frame, and right before stopping, for the last. stop_recording keeps the frames; export makes the GIF: with download: true it's saved to the Downloads folder on this computer, and the result says where; with coordinate (a drop target) or ref (a file input), it's put on the page, as upload_image does. clear discards the frames. A recording is this Claude session's, in whichever of its tabs it acts. Labels don't show what was typed.",
  {
    action: z.enum(["start_recording", "stop_recording", "export", "clear"]).describe("Action to perform: 'start_recording' (begin capturing), 'stop_recording' (stop capturing but keep frames), 'export' (generate and export GIF), 'clear' (discard frames)"),
    tabId: z.number().describe("A tab you're using (in the MCP tab group, or shared with you). For export with coordinate or ref, the tab to put the GIF in."),
    download: z.boolean().optional().describe("For 'export': true to save the GIF to the Downloads folder on this computer."),
    filename: z.string().optional().describe("Optional filename for exported GIF (default: 'recording-[timestamp].gif'). For 'export' action only."),
    coordinate: z.array(z.number()).min(2).max(2).optional().describe("For 'export': [x, y] in screenshot pixels of a drop target on the page (one that takes files dropped on it), to put the GIF there instead of saving it."),
    ref: z.string().optional().describe("For 'export': a file input's ref from read_page or find, to put the GIF in instead of saving it."),
    options: z.object({
      showClickIndicators: z.boolean().optional().describe("Show orange circles at click locations (default: true)"),
      showDragPaths: z.boolean().optional().describe("Show red arrows for drag actions (default: true)"),
      showActionLabels: z.boolean().optional().describe("Show black labels describing actions (default: true)"),
      showProgressBar: z.boolean().optional().describe("Show orange progress bar at bottom (default: true)"),
      showWatermark: z.boolean().optional().describe("Show Claude logo watermark (default: true)"),
      quality: z.number().optional().describe("GIF compression quality, 1-30 (lower = better quality, slower encoding). Default: 10"),
    }).optional().describe("Optional GIF enhancement options for 'export' action. Properties: showClickIndicators (bool), showDragPaths (bool), showActionLabels (bool), showProgressBar (bool), showWatermark (bool), quality (number 1-30). All default to true except quality (default: 10)."),
  },
  async (args, extra) => {
    const result = await callTool("gif_creator", args, extra);
    return args.action === "export" && !result.isError ? saveGif(result) : result;
  }
);

// 9. javascript_tool
server.tool(
  "javascript_tool",
  "Execute JavaScript code in the context of the current page. The code runs in the page's context and can interact with the DOM, window object, and page variables. Returns the result of the last expression (or of `return`) or any thrown errors. Top-level `await` works. Cookie strings, tokens and values stored under names like password, token, secret or session are hidden from the result. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.",
  {
    action: z.literal("javascript_exec").describe("Must be set to 'javascript_exec'"),
    text: z.string().describe("The JavaScript code to execute. The code will be evaluated in the page context. The result of the last expression will be returned automatically (e.g., 'window.myData.value'); 'return' and top-level 'await' also work. You can access and modify the DOM, call page functions, and interact with page variables."),
    tabId: z.number().describe("Tab ID to execute the code in. Must be a tab in the current group, or one the user shared with you. Use tabs_context_mcp first if you don't have a valid tab ID."),
    timeout: z.number().optional().describe("Seconds to wait for the result (default 30, max 50). A script still running after that is reported as timed out."),
  },
  async (args, extra) => callTool("javascript_tool", args, extra)
);

// Waiting for the page.
server.tool(
  "wait_for",
  "Wait for something to happen on a page: run a JavaScript check again and again until it returns something, then return that. Use it instead of calling javascript_tool in a loop, or computer wait, whenever you're waiting on the page: a reply in a chat, a job or an upload finishing, an element or a text appearing, the URL changing. The check runs as javascript_tool's code does (the last expression is the result, top-level await works), once per interval, from the extension, so it keeps going while the page reloads or navigates, and in a tab in the background. It returns as soon as the result is anything but undefined, null, false, 0, \"\", [] or {} (with until: \"changed\", as soon as it differs from the first check's), or says so when the timeout passes first: call it again to wait longer. Write the check to return what you want to read, and nothing while there's none yet, e.g. `[...document.querySelectorAll('.message')].slice(5).map(m => m.innerText)` to wait for messages after the first five. Keep it cheap and read-only, and make it not throw while there's nothing yet (`document.querySelector('#status')?.innerText`): a check that throws ends the wait. Also works in browser_batch: click, wait_for the outcome, screenshot.",
  {
    tabId: z.number().describe("Tab to watch. Must be in your tab group or shared with you."),
    text: z.string().describe("The JavaScript check, run like javascript_tool's text on every check."),
    until: z.enum(["non_empty", "changed"]).optional().describe('"non_empty" (default): return when the check returns something. "changed": return when it returns something else than the first time, with both values; for a plain reading like document.title or a status text.'),
    timeout: z.number().optional().describe("Seconds to wait at most (default 120, max 600)."),
    interval: z.number().optional().describe("Seconds between checks (default 1, from 0.25 to 60)."),
  },
  async (args, extra) => callTool("wait_for", args, extra)
);

// The user's turn.
server.tool(
  "request_user_action",
  "Ask the user to do something themselves in a tab, and wait until they have. Use it for what you must not or can't do yourself: a CAPTCHA or another check that a human is there, typing a password or a one-time code, signing in, approving a payment or a purchase, anything they should decide by their own hand. The tab is shown to them, the element given by ref (from read_page or find) is outlined, and your message appears next to it with Done and Can't buttons; they act with their own mouse and keyboard. It returns when they press Done or Can't, click the outlined element (with end_on_click), the page loads something else (a sign-in form sent, say), or the timeout passes. You learn which, never what they typed. Take a screenshot afterwards to see where things stand. While it waits, the page's dialogs are left to the user.",
  {
    tabId: z.number().describe("Tab where the user should act. Must be in your tab group or shared with you."),
    message: z.string().describe("What the user should do, in a sentence or two (shown on the page, at most 300 characters), e.g. \"Please solve this CAPTCHA, then press Done.\""),
    ref: z.string().optional().describe("The element to outline (from read_page or find). Without it, only the message is shown."),
    end_on_click: z.boolean().optional().describe("Also end when the user clicks the outlined element (for a button they should press themselves)."),
    timeout: z.number().optional().describe("Seconds to wait at most (default 300, max 600)."),
  },
  async (args, extra) => callTool("request_user_action", args, extra)
);

// Flows recorded once and played back.
server.tool(
  "record_profile",
  "Profiles are flows done once in this browser and played back later in one call. The user records their own with the extension's toolbar button (Record, then Stop and save); you can save one from what you just did. list: the saved profiles, with what each does, the page it starts at and the values it fills in, each with its field. play: runs one by name in a tab, finding each element again by its role and name (waiting up to 6 s for it), so it works on the page as it is now; it stops at the first step it can't match, or that fell short (something else got the click, a field didn't take its value, the page asked something other than when it was recorded), and says how far it got, so you can do the rest by hand. A step where the user typed a password or a code, or chose a file, stops it: profiles don't keep those (ask the user with request_user_action). values replaces values it fills in: {\"recorded value, as list shows it\": \"value to use\"}, or {\"Field: recorded value\": \"value to use\"} where several fields hold the same one; if one matches nothing, or several, nothing is played and the answer has the right names. save: keeps the clicks, typing, keys and form values you did in a tab in this conversation, from your last navigate there, as a profile under name and description (one of yours with that name is replaced); what you did inside a frame, and drags, aren't kept, and the answer says so. Play a profile when one's description matches what the user wants; save one after a flow the user is likely to want again, or when they ask.",
  {
    action: z.enum(["list", "play", "save"]).describe("list, play or save."),
    name: z.string().optional().describe("The profile's name (play, save)."),
    tabId: z.number().optional().describe("The tab to play it in, or whose actions to save (play, save)."),
    description: z.string().optional().describe("What the profile does, in a sentence (save)."),
    values: z.record(z.string(), z.string()).optional().describe("Values to fill in instead of the recorded ones, by the recorded value, or \"Field: recorded value\" (play). For a list that takes several choices, the new value is all of them, with commas between."),
  },
  async (args, extra) => callTool("record_profile", args, extra)
);

// 10. read_console_messages
server.tool(
  "read_console_messages",
  "Read browser console messages (console.log, console.error, console.warn, etc.), uncaught errors and unhandled promise rejections from a specific tab. Useful for debugging JavaScript errors, viewing application logs, or understanding what's happening in the browser console. Returns console messages from the current page only, recorded since you started using the tab. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs. IMPORTANT: Always provide a pattern to filter messages - without a pattern, you may get too many irrelevant messages.",
  {
    tabId: z.number().describe("Tab ID to read console messages from. Must be a tab in the current group, or one the user shared with you. Use tabs_context_mcp first if you don't have a valid tab ID."),
    pattern: z.string().optional().describe("Regex pattern to filter console messages. Only messages matching this pattern will be returned (e.g., 'error|warning' to find errors and warnings, 'MyApp' to filter app-specific logs). You should always provide a pattern to avoid getting too many irrelevant messages."),
    limit: z.number().optional().describe("Maximum number of messages to return. Defaults to 100. Increase only if you need more results."),
    onlyErrors: z.boolean().optional().describe("If true, only return error and exception messages. Default is false (return all message types)."),
    clear: z.boolean().optional().describe("If true, clear the console messages after reading to avoid duplicates on subsequent calls. Default is false."),
  },
  async (args, extra) => callTool("read_console_messages", args, extra)
);

// 11. read_network_requests
server.tool(
  "read_network_requests",
  "Read HTTP network requests (XHR, Fetch, documents, images, etc.) from a specific tab. Useful for debugging API calls, monitoring network activity, or understanding what requests a page is making. Returns all network requests made by the current page, including cross-origin requests. In a tab the user shared, only requests made after they shared it are recorded. Requests are automatically cleared when the page navigates to a different domain. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.",
  {
    tabId: z.number().describe("Tab ID to read network requests from. Must be a tab in the current group, or one the user shared with you. Use tabs_context_mcp first if you don't have a valid tab ID."),
    urlPattern: z.string().optional().describe("Optional URL pattern to filter requests. Only requests whose URL contains this string will be returned (e.g., '/api/' to filter API calls, 'example.com' to filter by domain)."),
    limit: z.number().optional().describe("Maximum number of requests to return. Defaults to 100. Increase only if you need more results."),
    clear: z.boolean().optional().describe("If true, clear the network requests after reading to avoid duplicates on subsequent calls. Default is false."),
  },
  async (args, extra) => callTool("read_network_requests", args, extra)
);

// 12. read_page
server.tool(
  "read_page",
  "Get an accessibility tree representation of the visible elements on the page, and of the frames on it (each one after the page, under a heading). Elements without a role or a name are left out. Output is limited to 50000 characters by default; longer output is cut, and says so: then use a smaller depth or focus on a specific element using ref_id. Optionally filter for only interactive elements. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.",
  {
    tabId: z.number().describe("Tab ID to read from. Must be a tab in the current group, or one the user shared with you. Use tabs_context_mcp first if you don't have a valid tab ID."),
    filter: z.enum(["interactive", "all"]).optional().describe('Filter elements: "interactive" for buttons/links/inputs only, "all" for all visible elements with a role or a name (default: all)'),
    depth: z.number().optional().describe("Maximum depth of the tree shown (default: 15). Use a smaller depth if output is too large."),
    ref_id: z.string().optional().describe("Reference ID of a parent element to read. Will return the specified element and all its children. Use this to focus on a specific part of the page when output is too large."),
    max_chars: z.number().optional().describe("Maximum characters for output (default: 50000). Set to a higher value if your client can handle large outputs."),
    delta: z.boolean().optional().describe("true to get only what changed since your last read_page of this tab with the same options and URL: lines starting \"- \" are gone, \"+ \" are new, \"@@ line N @@\" says where in the new tree; \"Unchanged\" when nothing changed. Refs in lines that didn't change still work. Use it only while that last output is still in your context. The full tree comes instead the first time, after a navigation, or when most of it changed."),
  },
  async (args, extra) => callTool("read_page", args, extra)
);

// 13. resize_window
server.tool(
  "resize_window",
  "Resize the current browser window to specified dimensions. Useful for testing responsive designs or setting up specific screen sizes. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.",
  {
    width: z.number().describe("Target window width in pixels"),
    height: z.number().describe("Target window height in pixels"),
    tabId: z.number().describe("Tab ID to get the window for. Must be a tab in the current group (a tab the user shared is in their window, which keeps its size: see tabs_request_handover). Use tabs_context_mcp first if you don't have a valid tab ID."),
  },
  async (args, extra) => callTool("resize_window", args, extra)
);

// 16. switch_browser
server.tool(
  "switch_browser",
  "Not available in this extension, and every call returns an error: it uses whichever Firefox has it loaded. To use another Firefox, the user can install the extension there and close the other one.",
  {},
  async (args, extra) => callTool("switch_browser", args, extra)
);

// 17. update_plan
server.tool(
  "update_plan",
  "Note your plan: the domains you intend to visit and your approach. This extension has no approval step: nothing is shown to the user and no domain needs approving, so tell them your plan in the conversation if they should see it.",
  {
    domains: z.array(z.string()).describe("List of domains you will visit (e.g., ['github.com', 'stackoverflow.com'])."),
    approach: z.array(z.string()).describe("High-level description of what you will do. Focus on outcomes and key actions, not implementation details. Be concise - aim for 3-7 items."),
  },
  async (args, extra) => callTool("update_plan", args, extra)
);

// 18. upload_image
server.tool(
  "upload_image",
  "Upload a screenshot taken earlier (the computer tool's screenshot action, by the ID its result gives) to a file input, or drop it on a page element. Give either ref (a file input from read_page or find, hidden ones too) or coordinate (a drop target, in screenshot pixels). Don't click a file input instead: that opens a file picker you can't see.",
  {
    imageId: z.string().describe("ID of a screenshot taken earlier with the computer tool (its 10 most recent are kept)."),
    tabId: z.number().describe("Tab ID where the target element is located. This is where the image will be uploaded to."),
    ref: z.string().optional().describe('Element reference ID of a file input from read_page or find tools (e.g., "ref_1"). Provide either ref or coordinate, not both.'),
    coordinate: z.array(z.number()).optional().describe("[x, y] in screenshot pixels, for a drop target (a page that takes files dropped on it). Provide either ref or coordinate, not both."),
    filename: z.string().optional().describe('Optional filename for the uploaded file (default: "screenshot.jpg")'),
  },
  async (args, extra) => callTool("upload_image", args, extra)
);

server.tool(
  "file_upload",
  "Upload files from this computer (by absolute path) to a file input on the page: find the <input type=\"file\"> with read_page or find and pass its ref. Don't click a file input instead: that opens a file picker you can't see. The user is asked first, in this app's prompt; if the app can't show one, the result tells you to ask them in the conversation and call again with confirmed: true. At most 10 MB in one call.",
  {
    paths: z.array(z.string()).min(1).describe("Absolute paths of the files to upload, on this computer."),
    ref: z.string().describe('Element reference ID of the file input from read_page or find tools (e.g., "ref_1").'),
    tabId: z.number().describe("Tab ID where the file input is. Must be a tab in the current group, or one the user shared with you."),
    confirmed: z.boolean().optional().describe("Only when this tool told you to ask in the conversation: true once the user agreed there."),
  },
  async (args, extra) => requestFileUpload(args, extra)
);

server.tool(
  "debug",
  "Read what the extension actually did, as one timestamped list: tool calls with their arguments (what was typed is left out), how long they took, where each click, hover and scroll went (which element, which frame), how screenshots were taken, and pages that didn't answer. It holds what results leave out, so use it to check an action had the effect you meant, or to see where time went. It says how far back it reaches and how much was dropped.",
  {
    limit: z.number().optional().describe("How many of the latest matching events to show (default 100, at most 1000)."),
    kind: z.enum(["tool", "input", "screenshot", "page", "tab"]).optional().describe('Only this kind: "tool" (calls and their outcome), "input" (where clicks, keys and scrolls went), "screenshot" (how one was taken), "page" (frames and pages that didn\'t answer), "tab" (tabs another add-on reopened under a new ID).'),
    filter: z.string().optional().describe("Only events containing this text."),
    tabId: z.number().optional().describe("Only events for this tab."),
    since_ms: z.number().optional().describe("Only events from the last this many milliseconds, e.g. 5000 for what the last action did."),
    clear: z.boolean().optional().describe("Empty the list after reading it."),
  },
  async (args, extra) => callTool("debug", args, extra)
);

server.tool(
  "get_config",
  "Read the extension's settings: what applies to every tab, what was set for single tabs, and the list of settings with what each one does (read it before changing one). With tabId, also what applies to that tab.",
  {
    tabId: z.number().optional().describe("Also show the settings that apply to this tab."),
  },
  async (args, extra) => callTool("get_config", args, extra)
);

server.tool(
  "set_config",
  "Change one of the extension's settings (get_config lists them). Without tabId it changes what applies to every tab; with tabId, only that tab, until it's closed. value null removes the setting, back to the default. Settings for every tab stay set until changed. When the user asks for human input or human behaviour (acting like a person, not a bot), set humanize to true and use the computer tool's mouse and keyboard actions.",
  {
    key: z.string().describe('The setting, as get_config names it (e.g. "humanize").'),
    value: z.union([z.boolean(), z.number(), z.string(), z.null()]).describe("Its new value, or null to remove it."),
    tabId: z.number().optional().describe("Only for this tab."),
  },
  async (args, extra) => callTool("set_config", args, extra)
);

server.tool(
  "headless_browser",
  "Use a headless Firefox: a second one without a window, separate from the user's (none of their tabs or logins). It suits work the user doesn't need to watch, such as reading many pages; for anything they want to see, or do themselves, use the normal tools. It only works if the user switched it on in the extension's settings, and starting it asks the user. Start it only when it helps the task, and close it when you're done.\n\nActions: \"start\" starts it (asking the user first, and on first use which profile it should have). \"run\" runs tool calls in it, like browser_batch: the only way to reach it, since every other tool works in the user's Firefox. \"close\" closes it. \"status\" says whether it's switched on and running. \"setup\" asks the user again which profile it should have, when they want to change it. \"sign_in\" opens its kept profile in an ordinary Firefox window for the user to sign in to sites; only when they want that.",
  {
    action: z.enum(["start", "run", "close", "status", "setup", "sign_in"]).describe("What to do."),
    actions: z.array(z.object({
      name: z.string().describe("The tool's name, e.g. navigate or computer."),
      input: z.record(z.string(), z.any()).optional().describe("Its arguments, as when calling it on its own. Tab IDs are the headless Firefox's own."),
    })).optional().describe(`For run: the calls, one after another (1 to ${BATCH_MAX}), until one fails.`),
    reason: z.string().optional().describe("For start: one short sentence, shown to the user, on what you need it for."),
    permission: z.enum(["once", "session", "always", "auto"]).optional().describe("Only when this tool told you to ask in the conversation: what the user chose there."),
    profile: z.enum(["empty", "kept"]).optional().describe("Only when this tool told you to ask in the conversation: what the user chose there."),
    confirmed: z.boolean().optional().describe("Only when this tool told you to ask in the conversation: true once the user answered there."),
  },
  async (args, extra) => headlessBrowser(args, extra)
);

// --- Start MCP server ---

const transport = new StdioServerTransport();
await server.connect(transport);

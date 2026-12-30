// Where the MCP server listens: must match its port (host/mcp-server.js,
// default 18765).
const SERVER_URL = "ws://127.0.0.1:18765";

// Null in the user's own Firefox. When the server starts a headless Firefox
// (see headless.js), it runs a copy of this extension there, with this file
// written anew: that copy's own SERVER_URL, and here the user's settings,
// { blockedSites, config }.
const HEADLESS = null;

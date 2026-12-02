module.exports = function handler(_req, res) {
  res.setHeader("cache-control", "no-store");
  res.status(200).json({
    ok: true,
    service: "icloud-relay",
    mcp: "/mcp",
    runtime: "vercel-node",
  });
};

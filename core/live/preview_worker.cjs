const { createServer } = require("node:http");
const { randomBytes } = require("node:crypto");
const clients = new Set();
const nonce = randomBytes(24).toString("hex");
const path = "/" + randomBytes(32).toString("hex");
let source = "";
const server = createServer(
  { headersTimeout: 5000, requestTimeout: 5000, maxHeaderSize: 4096 },
  (req, res) => {
    const host = "127.0.0.1:" + server.address().port;
    if (
      req.method !== "GET" ||
      req.headers.host !== host ||
      (req.headers.origin && req.headers.origin !== "http://" + host) ||
      ![path, path + "/changes"].includes(req.url)
    ) {
      res.writeHead(403);
      res.end();
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (req.url === path + "/changes") {
      if (clients.size >= 4) {
        res.writeHead(429);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      clients.add(res);
      res.once("close", () => clients.delete(res));
      res.write("data: " + JSON.stringify(source) + "\n\n");
      return;
    }
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; connect-src 'self'; script-src 'nonce-" +
        nonce +
        "'",
    );
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    // A detached template never executes imported markup. Rebuild only static nodes, without attributes.
    res.end(`<!doctype html><meta charset="utf-8"><title>Private preview</title><main></main>
<script nonce="${nonce}">
const allowed=new Set("H1 H2 H3 H4 H5 H6 P ARTICLE HEADER FOOTER SECTION NAV UL OL LI STRONG EM DIV MAIN SPAN PRE CODE BR HR BUTTON".split(" "));
function copy(node,depth=0){
if(depth>64)return document.createTextNode("");
if(node.nodeType===3)return document.createTextNode(node.data);
if(!allowed.has(node.nodeName))return document.createTextNode("");
const safe=document.createElement(node.localName);
for(const child of node.childNodes)safe.appendChild(copy(child,depth+1));
return safe;
}
const events=new EventSource(location.pathname+"/changes");
events.onmessage=event=>{
const t=document.createElement("template");
t.innerHTML=JSON.parse(event.data);
document.querySelector("main").replaceChildren(...Array.from(t.content.childNodes,n=>copy(n)));
};
events.onerror=()=>events.close();
</script>`);
  },
);
server.maxConnections = 8;
server.on("error", (err) => {
  process.send({ error: err.code }, () => process.exit(1));
});
process.on("disconnect", () => process.exit(0));
process.on("message", (msg) => {
  source = msg.source;
  if (msg.mode === "start") {
    server.listen(msg.port, "127.0.0.1", () =>
      process.send({ url: "http://127.0.0.1:" + server.address().port + path }),
    );
  } else {
    for (const client of clients)
      if (!client.write("data: " + JSON.stringify(source) + "\n\n"))
        client.destroy();
    process.send({ revision: msg.revision });
  }
});
setTimeout(() => process.exit(0), 300000).unref();

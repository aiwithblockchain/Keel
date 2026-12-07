// APNs transport control probe: uses Node's HTTP/2 client (ALPN h2) directly.
// No credentials needed; a bogus JWT is expected to fail with 403.
//
//   node scripts/apns-probe.mjs
import http2 from "node:http2";

const host = process.env.APNS_HOST ?? "api.sandbox.push.apple.com";
const client = http2.connect(`https://${host}`);
client.on("error", (error) => {
  console.error("connect error:", error.message);
  process.exitCode = 1;
});

const req = client.request({
  ":method": "POST",
  ":path": `/3/device/${"0".repeat(64)}`,
  authorization: `bearer ${process.env.APNS_JWT ?? "invalid.jwt.token"}`,
  "apns-topic": process.env.APNS_TOPIC ?? "com.example.keel.poc",
  "apns-push-type": "alert",
  "content-type": "application/json",
});

req.setEncoding("utf8");
let body = "";
req.on("data", (chunk) => { body += chunk; });
req.on("response", (headers) => {
  console.log("alpn:", client.alpnProtocol);
  console.log("status:", headers[":status"]);
  console.log("apns-id:", headers["apns-id"] ?? "(none)");
});
req.on("end", () => {
  console.log("body:", body);
  client.close();
});
req.end(JSON.stringify({ aps: { alert: "probe" } }));

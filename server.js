// Mock OMS "pub-sub-transform" server for WMS2 functional testing.
// Mirrors the calls made by wms2-platform ClientWrapper (base URL = `transform.base.url`).
// Zero dependencies: Node >= 18.

const http = require("http");

const PORT = Number(process.env.PORT) || 8080;
const BASE = "/pub-sub-transform/api/transform/oms";
// Comma-separated route keys to force a failure response, e.g. FAIL_ROUTES=pack,manifest
const FAIL_ROUTES = new Set((process.env.FAIL_ROUTES || "").split(",").map((s) => s.trim()).filter(Boolean));
// Base for document URLs handed to WMS. WMS downloads these (invoice, labels), so by default they
// point back at this server's /docs route, which serves a real PDF. Override only if needed.
const DOC_BASE_URL = process.env.DOC_BASE_URL || process.env.RENDER_EXTERNAL_URL;
// Transporter on labels must match the one picked on the WMS manifest screen (MANIFEST_ERR_010).
const TRANSPORTER = process.env.TRANSPORTER || "MOCK_TRANSPORTER";
const MAX_LOG = 100;

const requestLog = [];
let counter = 0;
let docBase = DOC_BASE_URL ? `${DOC_BASE_URL.replace(/\/+$/, "")}/docs` : null;

// Numeric ids unique across restarts (Render free tier restarts often). WMS dedupes manifests by
// external id and looks labels up by AWB, so a reused id would silently link the wrong record.
// Stays below Number.MAX_SAFE_INTEGER so it fits a Java Long exactly.
const nextId = () => Date.now() * 1000 + (counter++ % 1000);
const now = () => new Date().toISOString();
const doc = (name, id) => `${docBase}/${name}-${id}.pdf`;

// Minimal valid one-page PDF showing `text`.
function makePdf(text) {
  const safe = text.replace(/[\\()]/g, "\\$&");
  const stream = `BT /F1 18 Tf 72 720 Td (${safe}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((obj, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  pdf += offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

// ---- Route handlers: each returns { status, body } ----

// POST /shipments/channel -> ShipmentResponseData (close shipment / pack)
function pack(body) {
  const id = nextId();
  const ref = body.channelOrderId || id;
  const packBoxes = (body.shipments || [])
    .flatMap((s) => s.packBoxes || [])
    .filter((b) => b && b.boxCode)
    .map((b) => ({
      boxCode: b.boxCode,
      awbNumber: `MOCKAWB${id}${b.boxCode}`,
      boxLabelUrl: doc(`box-label-${b.boxCode}`, id),
    }));
  return {
    status: 200,
    body: {
      externalShipmentId: `MOCK-SHP-${ref}-${id}`,
      transporter: TRANSPORTER,
      packageSku: null,
      invoice: {
        clientId: body.clientId ?? null,
        externalInvoiceId: `MOCK-INV-${ref}-${id}`,
        generatedInvoiceId: `MOCK-GEN-INV-${ref}-${id}`,
        documentUrl: doc("invoice", id),
        qrCode: `MOCK-QR-${id}`,
        externalInvoiceDate: now(),
        generatedInvoiceDate: now(),
      },
      // awbNumber is how the manifest screen finds the shipment's label (parcel flow)
      shippingLabels: [{ awbNumber: `MOCKAWB${id}`, documentUrl: doc("shipping-label", id), type: "SHIPMENT" }],
      packBoxes,
    },
  };
}

// POST /manifest/channel -> ManifestResponseData[] (must be a non-empty array)
function manifest(body) {
  const id = nextId();
  return {
    status: 200,
    body: [
      {
        externalManifestId: `MOCK-MAN-${id}`,
        documentUrl: doc("manifest", id),
        channelId: body.channelId ?? null,
        clientId: body.clientId ?? null,
        warehouseId: body.warehouseId ?? null,
        transporter: body.transporter || TRANSPORTER,
      },
    ],
  };
}

// POST /shipment-handover/channel -> OmsShipmentHandoverResponse
function handover() {
  const id = nextId();
  return {
    status: 200,
    body: {
      handoverId: id,
      documentUrl: doc("handover", id),
      lrDocumentUrl: doc("lr", id),
      receiptDocumentUrl: doc("receipt", id),
      ewayBillDocumentUrl: doc("eway-bill", id),
    },
  };
}

// POST /manifest/channel/combined -> SManifestResponse
function combinedManifestHandover() {
  const id = nextId();
  return { status: 200, body: { manifestCode: `MOCK-MAN-${id}`, handoverDocumentUrl: doc("handover", id) } };
}

// POST /substitution/substitute-skus -> RequestSubstituteSkusData
function substituteSkus() {
  return { status: 200, body: { substituteOptionsList: [] } };
}

// POST /gate-entry/close -> any body, status must be exactly 200
function closeGateEntry() {
  return { status: 200, body: { success: true } };
}

// POST /order/notification/channel-order -> 2xx, body ignored
function acceptRejectOrder() {
  return { status: 200, body: { success: true } };
}

const ROUTES = {
  [`${BASE}/shipments/channel`]: ["pack", pack],
  [`${BASE}/manifest/channel`]: ["manifest", manifest],
  [`${BASE}/manifest/channel/combined`]: ["combined", combinedManifestHandover],
  [`${BASE}/shipment-handover/channel`]: ["handover", handover],
  [`${BASE}/substitution/substitute-skus`]: ["substitute", substituteSkus],
  [`${BASE}/gate-entry/close`]: ["gate-entry", closeGateEntry],
  [`${BASE}/order/notification/channel-order`]: ["accept-reject", acceptRejectOrder],
};

// ---- HTTP plumbing ----

function send(res, status, body) {
  const payload = body === undefined ? "" : JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        resolve({ _raw: data });
      }
    });
  });
}

function record(entry) {
  requestLog.unshift(entry);
  if (requestLog.length > MAX_LOG) requestLog.pop();
  console.log(JSON.stringify(entry));
}

const server = http.createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost").pathname.replace(/\/+$/, "") || "/";

  if (!docBase && req.headers.host) {
    const proto = req.headers["x-forwarded-proto"] || "http";
    docBase = `${proto}://${req.headers.host}/docs`;
  }

  if (req.method === "GET" && path.startsWith("/docs/")) {
    const name = decodeURIComponent(path.slice("/docs/".length)).replace(/\.pdf$/, "");
    res.writeHead(200, { "Content-Type": "application/pdf" });
    return res.end(makePdf(`Mock OMS document: ${name}`));
  }

  if (req.method === "GET" && (path === "/" || path === "/health")) {
    return send(res, 200, { status: "UP", routes: Object.keys(ROUTES), failRoutes: [...FAIL_ROUTES] });
  }
  if (req.method === "GET" && path === "/__requests") {
    return send(res, 200, requestLog);
  }
  if (req.method === "DELETE" && path === "/__requests") {
    requestLog.length = 0;
    return send(res, 200, { cleared: true });
  }

  const route = ROUTES[path];
  const body = req.method === "POST" ? await readBody(req) : {};

  let result;
  if (!route || req.method !== "POST") {
    // ClientWrapper surfaces the "message" field of error bodies
    result = { status: 404, body: { message: `Mock OMS: no route for ${req.method} ${path}` } };
  } else if (FAIL_ROUTES.has(route[0])) {
    result = { status: 500, body: { message: `Mock OMS: forced failure for '${route[0]}' (FAIL_ROUTES)` } };
  } else {
    result = route[1](body);
  }

  record({
    at: now(),
    method: req.method,
    path,
    route: route ? route[0] : null,
    status: result.status,
    authUserName: req.headers["authusername"] || null,
    request: body,
    response: result.body,
  });
  send(res, result.status, result.body);
});

server.listen(PORT, () => console.log(`Mock OMS listening on :${PORT}`));

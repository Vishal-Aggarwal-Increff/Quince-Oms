// Mock OMS "pub-sub-transform" server for WMS2 functional testing.
// Mirrors the calls made by wms2-platform ClientWrapper (base URL = `transform.base.url`).
// Zero dependencies: Node >= 18.

const http = require("http");

const PORT = Number(process.env.PORT) || 8080;
const BASE = "/pub-sub-transform/api/transform/oms";
// Comma-separated route keys to force a failure response, e.g. FAIL_ROUTES=pack,manifest
const FAIL_ROUTES = new Set((process.env.FAIL_ROUTES || "").split(",").map((s) => s.trim()).filter(Boolean));
const DOC_BASE_URL = process.env.DOC_BASE_URL || "https://example.com/mock-docs";
const MAX_LOG = 100;

const requestLog = [];
let counter = 0;

const nextId = () => ++counter;
const now = () => new Date().toISOString();
const doc = (name, id) => `${DOC_BASE_URL}/${name}-${id}.pdf`;

// ---- Route handlers: each returns { status, body } ----

// POST /shipments/channel -> ShipmentResponseData (close shipment / pack)
function pack(body) {
  const id = nextId();
  const ref = body.channelOrderId || id;
  const packBoxes = (body.shipments || [])
    .flatMap((s) => s.packBoxes || [])
    .filter((b) => b && b.boxCode)
    .map((b) => ({ boxCode: b.boxCode, boxLabelUrl: doc(`box-label-${b.boxCode}`, id) }));
  return {
    status: 200,
    body: {
      externalShipmentId: `MOCK-SHP-${ref}-${id}`,
      transporter: "MOCK_TRANSPORTER",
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
      shippingLabels: [{ documentUrl: doc("shipping-label", id), type: "SHIPMENT" }],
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
        transporter: body.transporter || "MOCK_TRANSPORTER",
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

# Quince-Oms

Mock OMS (`pub-sub-transform`) server for WMS2 functional testing. It answers every call WMS2 makes through
`wms2-platform` `ClientWrapper`, so shipment close (pack), manifest, handover and the other OMS flows can be
tested without a real OMS.

Zero dependencies, Node >= 18.

## Run locally

```bash
npm start            # listens on $PORT, default 8080
curl localhost:8080/health
```

## Deploy on Render

1. New → **Web Service** → connect this repo (or use **Blueprint** with `render.yaml`).
2. Runtime **Node**, build `npm install`, start `npm start`, health check `/health`.
3. Point WMS2 at it: set Vault key **`transform.base.url`** to the Render URL, e.g.
   `https://quince-oms.onrender.com` (no trailing slash), then restart WMS2.

Free Render instances sleep when idle; the first call after a sleep can take ~30–60 s and may time out in WMS2.
Hit `/health` first to wake it.

## Endpoints mocked (all `POST`, prefix `/pub-sub-transform/api/transform/oms`)

| Path | WMS2 flow | Response |
|---|---|---|
| `/shipments/channel` | Close shipment (pack) | `ShipmentResponseData` with `invoice`, `shippingLabels`, `packBoxes` (echoes box codes) |
| `/manifest/channel` | Manifest | `[ManifestResponseData]` (non-empty array) |
| `/manifest/channel/combined` | Combined manifest + handover | `SManifestResponse` |
| `/shipment-handover/channel` | Handover | `OmsShipmentHandoverResponse` |
| `/substitution/substitute-skus` | SKU substitution | `{ "substituteOptionsList": [] }` |
| `/gate-entry/close` | Gate entry close | `200 { "success": true }` |
| `/order/notification/channel-order` | Accept / reject order | `200` |

Unknown paths return `404 { "message": "Mock OMS: no route ..." }`; WMS2 shows that message in its error.

## Debugging

| Endpoint | Purpose |
|---|---|
| `GET /health` | Status, list of routes, active forced failures |
| `GET /__requests` | Last 100 requests WMS2 sent, with request and response bodies |
| `DELETE /__requests` | Clear that log |

Every request is also printed to the Render logs.

## Negative testing

Set env var `FAIL_ROUTES` to force a `500 { "message": ... }` for some routes, comma-separated:
`pack`, `manifest`, `combined`, `handover`, `substitute`, `gate-entry`, `accept-reject`.

Example: `FAIL_ROUTES=pack` makes close-shipment fail with the OMS error message.

## Documents

Document URLs in responses (invoice, labels, manifest, handover) point back at this server's
`GET /docs/<name>.pdf`, which serves a real one-page PDF. WMS downloads the invoice from that URL
(`download/invoice-and-labels`), so it must be reachable. The base comes from `DOC_BASE_URL`, else
Render's `RENDER_EXTERNAL_URL`, else the request's host.

## IDs, AWBs and transporter

- All ids (shipment, invoice, manifest, handover, AWB) are numeric-timestamp based, so they stay unique
  after the free Render instance restarts. WMS reuses an existing manifest with the same external id and
  finds labels by AWB, so repeated ids would link the wrong records.
- Shipping labels and pack boxes carry an `awbNumber`; the parcel manifest screen looks labels up by it.
- Labels use transporter `TRANSPORTER` (default `MOCK_TRANSPORTER`). When manifesting, pick the same
  transporter in WMS, or the manifest fails with a transporter mismatch.

Other env vars: `PORT` (set by Render), `TRANSPORTER`.

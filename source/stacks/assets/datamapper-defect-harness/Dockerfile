# Harness image for the ultravisor-lab "datamapper-remote-source" stack.
#
# One image, two entry points (the stack overrides Command per component):
#   node session-gate.js  — long-running session-gated recording proxy
#   node probe.js         — one-shot assertion runner, exits 0 (green) or 1 (red)
#
# Zero dependencies — node built-ins only — so there is no npm install layer.
# node:22-bookworm-slim matches Ultravisor's own runtime base.
FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json ./
COPY session-gate.js ./
COPY probe.js ./
COPY Extended-Schema.json ./

CMD ["node", "probe.js"]

# Row-level-authenticated meadow-endpoints API for the ultravisor-lab
# "datamapper-remote-source" stack.
#
# Unlike session-gate (a proxy that fakes the enforcement decision), this is a
# real meadow + meadow-endpoints service. Authorization runs inside
# meadow-endpoints' own behavior-injection hooks, so what it proves about a
# session-forwarding fix actually transfers to a production API.
FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund

COPY api.js ./
COPY Extended-Schema.json ./

EXPOSE 8397

CMD ["node", "api.js"]

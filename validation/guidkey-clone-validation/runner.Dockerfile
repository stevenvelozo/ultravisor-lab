# The runner's two drivers: oracledb (Thin mode, pure JS) to change source rows
# between clone runs, and pg to read what landed in the lake. The runner script
# itself is bind-mounted from this folder, so editing it needs no rebuild.
FROM node:22-alpine
WORKDIR /runner
RUN npm init -y >/dev/null && npm install --no-audit --no-fund oracledb@6.10.0 pg@8.13.1
ENV NODE_PATH=/runner/node_modules

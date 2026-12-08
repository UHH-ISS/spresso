FROM node:20.19.5-bookworm-slim@sha256:9e70124bd00f47dd023e349cd587132ae61892acc0e47ed641416c3e18f401c3

WORKDIR /workspace

COPY bench/package.json bench/package-lock.json bench/
RUN npm ci --prefix bench --ignore-scripts --no-audit --no-fund

COPY idp/ idp/
COPY rp/ rp/
COPY fwd/ fwd/
COPY bench/run.js bench/server_roles.js bench/browser_roles.js bench/

ENV NODE_PATH=/workspace/bench/node_modules
ENV OUTPUT_DIR=/workspace/results
ENV ITERATIONS=100000
ENV WARMUP=1000

CMD ["node", "bench/run.js"]

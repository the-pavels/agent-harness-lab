# The harness in its sandbox: the investigator kubeconfig is mounted at
# /kube/config, and the container's network reaches only the egress proxy.
# Build from the repo root (make sandbox-images): docker build -f harness/Dockerfile .
# .dockerignore lets in the package files and harness/*.ts only.
FROM node:26.13.1-alpine3.24 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:26.13.1-alpine3.24
ARG KUBECTL_VERSION=v1.36.4
ARG TARGETARCH
RUN wget -qO /usr/local/bin/kubectl "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${TARGETARCH}/kubectl" \
 && echo "$(wget -qO- "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${TARGETARCH}/kubectl.sha256")  /usr/local/bin/kubectl" | sha256sum -c - \
 && chmod 755 /usr/local/bin/kubectl
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY harness ./harness
ENV KUBECTL=/usr/local/bin/kubectl \
    INVESTIGATOR_KUBECONFIG=/kube/config \
    HARNESS_SANDBOX=1 \
    MODEL_API_URL=http://egress:8080
USER 10001:10001
ENTRYPOINT ["node", "harness/cli.ts"]

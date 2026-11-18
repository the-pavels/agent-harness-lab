FROM node:26.13.1-alpine3.24
WORKDIR /app
COPY egress.ts ./
USER 10001:10001
EXPOSE 6443 3128
CMD ["node", "egress.ts"]

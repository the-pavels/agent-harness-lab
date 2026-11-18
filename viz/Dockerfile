FROM node:26.13.1-alpine3.24
WORKDIR /app
COPY viz.ts build.ts ./
COPY static ./static
USER 10001
EXPOSE 8080
CMD ["node", "viz.ts"]

# The built page and its server, which needs nothing but Node:
#   pnpm --filter @nest/viewer build && docker build -t nest-viewer playground/viewer
FROM node:24-alpine
WORKDIR /viewer
COPY package.json server.ts ./
COPY dist ./dist
ENV HOST=0.0.0.0 PORT=3080
EXPOSE 3080
USER node
CMD ["node", "server.ts"]

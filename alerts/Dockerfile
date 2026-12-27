# Built from the top of the repository: docker build -f alerts/Dockerfile .
FROM node:22-alpine
WORKDIR /app
COPY cli/webapp ./cli/webapp
COPY alerts ./alerts
ENV DATA=/data/watches.json
CMD ["node", "alerts/run.js"]

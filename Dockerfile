FROM node:20-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
RUN mkdir -p data
ENV LLM_URL=http://host.docker.internal:11434/v1/chat/completions
ENV LLM_MODEL=qwen2.5:7b
EXPOSE 3000
CMD ["node", "src/core/agent.js"]
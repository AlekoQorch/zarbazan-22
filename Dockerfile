FROM python:3.12-slim
WORKDIR /app
COPY index.html styles.css app.js server.py data.json people-index.json ./
EXPOSE 8765
ENV PORT=8765
CMD ["python3", "server.py"]

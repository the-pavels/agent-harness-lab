FROM python:3.13-alpine
WORKDIR /app
COPY viz.py ./
COPY static ./static
USER 10001
EXPOSE 8080
CMD ["python3", "-u", "viz.py"]

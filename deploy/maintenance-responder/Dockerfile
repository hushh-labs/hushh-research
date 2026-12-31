FROM python:3.13-slim@sha256:493c6c74ffc9a9c235ac232846b1fef2820e08dcdf3ac3218b31a9ca074ff66d
COPY responder.py /responder.py
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["python", "-I", "-B", "-S", "/responder.py"]

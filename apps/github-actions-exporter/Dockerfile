FROM python:3.15-alpine@sha256:bbd1ee7fbacaa4773bb3043ab007801c98685f4b0098083e75e85b5a155e49cb

WORKDIR /app

COPY requirements.lock .
# The pinned base is already the newest python:3.15-alpine digest; pull fixed
# Alpine packages published after it was built. Nothing installs packages at
# runtime, so drop the packaging tools (and their vendored msgpack/urllib3/
# setuptools findings) once the requirements are in.
RUN apk upgrade --no-cache \
    && pip install --no-cache-dir -r requirements.lock \
    && pip uninstall -y pip setuptools wheel \
    && mkdir -p /var/lib/github-actions-exporter \
    && chown 65534:65534 /var/lib/github-actions-exporter

# The remote BuildKit source context can materialize source files as 0600.
# Set the runtime contract explicitly: this image executes as nobody below.
COPY --chmod=0644 exporter.py ./

USER 65534:65534

CMD ["python", "-u", "exporter.py"]

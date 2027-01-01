# Build only from the reviewed minimal context in ci-base-image.cloudbuild.yaml.
FROM node:24-bookworm-slim AS node24
RUN version=$(node -p process.versions.node) && mkdir -p "/node/$version" && mv /usr/local "/node/$version/x64"
FROM node:22-bookworm-slim AS node22
RUN version=$(node -p process.versions.node) && mkdir -p "/node/$version" && mv /usr/local "/node/$version/x64"
FROM ghcr.io/astral-sh/uv:0.10.10 AS uv
FROM eclipse-temurin:21-jdk-noble AS temurin

FROM mirror.gcr.io/library/ubuntu:24.04
SHELL ["/bin/bash", "-euo", "pipefail", "-c"]
COPY cloudbuild-lane-bootstrap.sh /usr/local/bin/ci-bootstrap
RUN bash /usr/local/bin/ci-bootstrap --install-base && \
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
        postgresql-16 libpq-dev postgresql-16-pgvector=0.6.0-1 && \
    if [[ -d /etc/postgresql/16/main ]]; then pg_dropcluster --stop 16 main; fi && \
    if [[ ! -x /usr/lib/postgresql/16/bin/pg_config ]]; then \
        ln -s "$(dpkg-divert --truename /usr/bin/pg_config)" /usr/lib/postgresql/16/bin/pg_config; \
    fi && \
    rm -rf /var/lib/apt/lists/*

# Keep the lane's system Python (with PyYAML) and root entrypoint intact.
WORKDIR /home/runner
RUN chmod 0644 /usr/local/bin/ci-bootstrap && \
    install -d -o runner -g runner hostedtoolcache hostedtoolcache/{node,uv,Java_Temurin-Hotspot_jdk}
COPY --from=node24 --chown=runner:runner /node/ hostedtoolcache/node/
COPY --from=node22 --chown=runner:runner /node/ hostedtoolcache/node/
COPY --from=uv --chown=runner:runner /uv /uvx hostedtoolcache/uv/0.10.10/
COPY --from=temurin --chown=runner:runner /opt/java/openjdk/ hostedtoolcache/Java_Temurin-Hotspot_jdk/21/x64/
COPY --chown=runner:runner gradle-wrapper.jar gradle-wrapper.properties /tmp/wrapper/
USER runner
RUN bin=/usr/lib/postgresql/16/bin && \
    test "$("$bin/pg_config" --bindir)" = "$bin" && \
    test -x "$bin/initdb" && test -x "$bin/pg_ctl" && \
    test -f /usr/share/postgresql/16/extension/vector.control
RUN ln -s uv/0.10.10 hostedtoolcache/uv-bootstrap && \
    UV_PYTHON_INSTALL_DIR="$PWD/hostedtoolcache/python" hostedtoolcache/uv-bootstrap/uv python install 3.13

# Google repository2-3.xml, cmdline-tools 16.0. Match ci.yml's exact SDK.
RUN export JAVA_HOME="$PWD/hostedtoolcache/Java_Temurin-Hotspot_jdk/21/x64" && \
    sdk="$PWD/android-sdk" && \
    curl -fsSL --retry 3 https://dl.google.com/android/repository/commandlinetools-linux-12266719_latest.zip -o /tmp/tools.zip && \
    echo '47e61d3bb57b5e907a74f225a767a767a8b4d7a5  /tmp/tools.zip' | sha1sum -c - && \
    mkdir -p "$sdk/cmdline-tools" && unzip -q /tmp/tools.zip -d "$sdk/cmdline-tools" && rm /tmp/tools.zip && \
    mv "$sdk/cmdline-tools/cmdline-tools" "$sdk/cmdline-tools/latest" && \
    manager="$sdk/cmdline-tools/latest/bin/sdkmanager" && \
    { printf 'y\n%.0s' {1..100} || true; } | "$manager" --sdk_root="$sdk" --licenses >/dev/null && \
    "$manager" --sdk_root="$sdk" platform-tools 'platforms;android-36' 'build-tools;36.0.0'

# Let the project's wrapper compute its own cache key. Verify both published
# Gradle checksums and restrict the distribution URL before running the JAR.
RUN cd /tmp/wrapper && \
    echo '7d3a4ac4de1c32b59bc6a4eb8ecb8e612ccd0cf1ae1e99f66902da64df296172  gradle-wrapper.jar' | sha256sum -c - && \
    grep -Fx 'distributionUrl=https\://services.gradle.org/distributions/gradle-8.14.3-all.zip' gradle-wrapper.properties && \
    printf '\ndistributionSha256Sum=ed1a8d686605fd7c23bdf62c7fc7add1c5b23b2bbc3721e661934ef4a4911d7c\n' >> gradle-wrapper.properties && \
    /home/runner/hostedtoolcache/Java_Temurin-Hotspot_jdk/21/x64/bin/java -cp gradle-wrapper.jar org.gradle.wrapper.GradleWrapperMain --version
RUN bash /usr/local/bin/ci-bootstrap --verify
USER root
WORKDIR /

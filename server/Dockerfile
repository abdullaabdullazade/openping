# OpenPing server image (used by docker-compose.ha.example.yml).
# docker build -t openping-server ./server
FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
COPY migrations ./migrations
RUN cargo build --release --locked

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 openping && install -d -o openping /var/lib/openping/data
COPY --from=build /src/target/release/openping-server /usr/local/bin/openping-server
USER openping
WORKDIR /var/lib/openping
ENV BIND_ADDR=0.0.0.0:4200
EXPOSE 4200
ENTRYPOINT ["openping-server"]

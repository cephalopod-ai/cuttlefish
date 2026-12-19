# Qdrant Setup

The optional Compose service provides a standalone vector database for development. The gateway has no Qdrant client or runtime dependency on this service.

## Docker Compose

A `docker-compose.yml` is provided at the repository root. It defines a single service:

```yaml
version: "3.8"

services:
  qdrant:
    image: qdrant/qdrant:v1.18.2
    container_name: qdrant
    ports:
      - "127.0.0.1:6333:6333"
    environment:
      QDRANT__SERVICE__API_KEY: ${QDRANT_API_KEY:-}
    volumes:
      - qdrant_data:/qdrant/storage
    restart: unless-stopped

volumes:
  qdrant_data:
```

Start it with:

```bash
docker compose up -d qdrant
```

The service will be reachable at `http://localhost:6333` **from this host only**.

## Security: never expose Qdrant unauthenticated

Qdrant has **no authentication or TLS by default**. The compose file above binds
the port to `127.0.0.1`, so the vector store is reachable only from the local
host. Do **not** change the mapping to `"6333:6333"` (which publishes on all
interfaces, `0.0.0.0`) unless every one of the following is true:

- `QDRANT_API_KEY` is set to a strong secret — docker-compose wires it into
  `QDRANT__SERVICE__API_KEY`, so the server rejects requests without a matching
  `api-key` header; and
- the endpoint is fronted by a TLS-terminating, authenticating reverse proxy (or
  is confined to a trusted private network segment).

## Connecting a development client

Copy `.env.example` to `.env` and set `QDRANT_API_KEY` to configure the Compose
service. Supply that key separately to your client. Configure the endpoint in
the client itself. For remote deployments use the HTTPS endpoint of the proxy.

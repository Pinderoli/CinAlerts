FROM python:3.12-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates tzdata \
  && rm -rf /var/lib/apt/lists/*

COPY scan-daily.sh /usr/local/bin/scan-daily.sh
RUN chmod +x /usr/local/bin/scan-daily.sh

ENV TZ=Europe/London
CMD ["/usr/local/bin/scan-daily.sh"]

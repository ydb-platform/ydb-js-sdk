# node, oven/bun
ARG image="node:26.14.0"

FROM ${image} AS base
WORKDIR /usr/src/app

COPY package.json dist/ ./

FROM base AS workload
ENV TOPIC_RESULT_FILE=/tmp/topic-result.json
ENTRYPOINT ["node", "topic-nightly.js"]

FROM workload AS bun-workload
ENTRYPOINT ["bun", "topic-nightly.js"]

FROM base AS default-workload
ENTRYPOINT ["node", "index.js"]
CMD [ \
	"--setup=kv.setup", "--kv.setup.prefill=1000", \
	"--worker=kv.read", "--kv.read.rps=1000", "--kv.read.keyspace=1000", \
	"--worker=kv.write", "--kv.write.rps=100", "--kv.write.keyspace=1000", \
	"--teardown=kv.teardown" \
]

# node, oven/bun
ARG image="node:26.14.0"

FROM ${image} AS workload
ENV TOPIC_RESULT_FILE=/tmp/topic-result.json
WORKDIR /usr/src/app

COPY package.json dist/ ./

ENTRYPOINT ["node", "index.js"]
CMD [ \
	"--setup=kv.setup", "--kv.setup.prefill=1000", \
	"--teardown=kv.teardown", \
	"--worker=kv.read", "--kv.read.rps=1000", "--kv.read.keyspace=1000", \
	"--worker=kv.write", "--kv.write.rps=100", "--kv.write.keyspace=1000" \
]

FROM workload AS bun-workload
ENTRYPOINT ["bun", "index.js"]

FROM workload AS default-workload

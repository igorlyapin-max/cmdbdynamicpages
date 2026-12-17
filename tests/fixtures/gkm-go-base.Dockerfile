ARG BASE_IMAGE=golang:1.26.12-alpine@sha256:d34389256c71ba781b9caf896befc399bc5327885fe91de8d3edf449a6c04b2c
FROM ${BASE_IMAGE}

RUN apk add --no-cache ca-certificates && update-ca-certificates

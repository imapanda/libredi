# Not an image: nothing builds this file. It names, by version and digest, the images that run while
# images.yml builds the images of a release, or check them, so that Dependabot updates them like the
# base images and nothing runs by a tag that can move. scripts/check-pins.sh checks that they are used.

# The builder: it runs every step of the builds, with its own Dockerfile frontend, and pushes with the
# registry credentials of the job. images.yml gives it to docker/setup-buildx-action.
FROM moby/buildkit:v0.35.2@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c AS buildkit
# What writes the SBOM that images.yml attests: build-image.sh gives it to the build.
FROM docker/buildkit-syft-scanner:1.13.0@sha256:a190379321cf51fba8c284a1834555b55e7bf58d577d574db23370461defc430 AS sbom
# What scripts/install.sh checks the signatures of a release with. The script is used alone, so it
# repeats this line: change it there too.
FROM ghcr.io/sigstore/cosign/cosign:v3.1.7@sha256:14c59b6bf8c81a92558aef3628978860e0ca4997797cff8d1bb363d61266134d AS cosign

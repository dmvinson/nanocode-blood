.PHONY: web watch test mac sim
web:
	bun build.mjs
watch:
	bun build.mjs --watch
test:
	cd .. && bun run build && bun client/coverage.mjs
mac sim:
	sh apple/build.sh $@

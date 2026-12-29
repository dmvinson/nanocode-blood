.PHONY: web watch test mac sim
web:
	bun build.mjs
watch:
	bun build.mjs --watch
test: web
	bun test ./view.test.mjs
mac sim:
	sh apple/build.sh $@

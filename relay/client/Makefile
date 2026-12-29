.PHONY: web watch test mac sim
web:
	node build.mjs
watch:
	node build.mjs --watch
test: web
	node --test view.test.mjs
mac sim:
	sh apple/build.sh $@

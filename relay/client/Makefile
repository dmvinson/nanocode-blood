.PHONY: web test mac sim
web:
	mkdir -p dist
	blood build relay.view --target wasm32-unknown-unknown --emit cdylib --opt z -o dist/view.wasm
	cp web/* dist/
test: web
	node --test view.test.mjs
mac sim:
	sh apple/build.sh $@

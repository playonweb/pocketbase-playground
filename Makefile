.PHONY: setup dev migrate stress-test build-single-binary

setup:
	./scripts/setup.sh

dev:
	./pocketbase serve --http=127.0.0.1:8090

migrate:
	./pocketbase migrate up

stress-test:
	npx tsx scripts/stress_test.ts

build-single-binary:
	cd frontend && npm install && npm run build
	@echo "Frontend built into pb_public/. Run 'make dev' to serve full-stack from a single binary."

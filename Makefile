.PHONY: setup dev dev-frontend migrate stress-test build-single-binary

setup:
	./scripts/setup.sh
	npm install

dev:
	./pocketbase serve --http=127.0.0.1:8090

dev-frontend:
	cd frontend && npm install && npm run dev

migrate:
	./pocketbase migrate up

stress-test:
	npx tsx scripts/stress_test.ts

build-single-binary:
	cd frontend && npm install && npm run build
	@echo "Frontend built into pb_public/. Run 'make dev' to serve full-stack from a single binary."

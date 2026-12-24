// infrastructure/jobs/workers/provisioning.worker.js
import { Worker } from "bullmq";
import { connection } from "../connection.js";
import { container } from "../../../container/index.js";
import { attachWorkerLifecycleLogging } from "../worker-events.js";

export function runProvisioningJob(job, scope) {
	if (job.data.action !== "cancelDisconnect") return scope.resolve("provisionSubscription").execute(job.data);

	// attemptsMade counts earlier attempts while a job is running.
	const isFinalAttempt = job.attemptsMade + 1 >= (job.opts?.attempts ?? 1);
	return scope.resolve("disconnectCanceledSubscription").execute({ ...job.data, isFinalAttempt });
}

export function createProvisioningWorker() {
	const worker = new Worker(
		"provisioning",
		async (job) => runProvisioningJob(job, container),
		{ connection, concurrency: 5 }
	);
	attachWorkerLifecycleLogging(worker, "provisioning", { notifyOnFailure: false });
	return worker;
}
/** The PDF files kept for an employee in GridFS: the generated offer letter and payslips. */
import { GridFSBucket, ObjectId } from 'mongodb';
import type { Response } from 'express';
import Mongo from './tools/mongo';

export const OFFER_LETTER_BUCKET = 'offer_letters';
export const SALARY_SLIP_BUCKET = 'salary_slips';
const bucket = (name: string) => new GridFSBucket(Mongo.getInstance().db, { bucketName: name });

export async function savePdf(bucketName: string, filename: string, content: Buffer): Promise<string> {
    const stream = bucket(bucketName).openUploadStream(filename, { contentType: 'application/pdf' });
    await new Promise<void>((resolve, reject) => { stream.on('finish', () => resolve()); stream.on('error', reject); stream.end(content); });
    return String(stream.id);
}

export async function deleteFile(bucketName: string, id: string | undefined): Promise<boolean> {
    if (!id || !ObjectId.isValid(id)) return false;
    return bucket(bucketName).delete(new ObjectId(id)).then(() => true, () => false);
}

/** Shows a stored PDF in the browser (these are made by this system, never uploaded); false when there is no such file. */
export async function sendPdf(res: Response, bucketName: string, id: string | undefined, filename: string): Promise<boolean> {
    if (!id || !ObjectId.isValid(id)) return false;
    const b = bucket(bucketName);
    if (!(await b.find({ _id: new ObjectId(id) }).toArray()).length) return false;
    // No `sandbox` policy here: browsers refuse to show a PDF in a sandboxed page.
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`,
        'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
    b.openDownloadStream(new ObjectId(id)).pipe(res);
    return true;
}

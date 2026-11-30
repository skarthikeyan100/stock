import Mongo from '../tools/mongo';

/** The next number (from 1) of a named counter in Mongo `counters`. A number taken is never handed out again. */
export async function nextSequence(name: string): Promise<number> {
    const r: any = await Mongo.getInstance().db.collection('counters').findOneAndUpdate({ _id: name as any }, { $inc: { seq: 1 } }, { upsert: true, returnOriginal: false });
    const seq = Number((r?.value ?? r)?.seq);
    if (!Number.isInteger(seq)) throw new Error(`could not allocate a number for ${name}`);
    return seq;
}

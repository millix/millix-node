// A token covers a quiet interval on one pool. Include queued work and
// failed writes, since an error need not mean that no rows changed.
export default class WriteRevision {
    constructor() {
        this.current = Symbol();
        this.pending = 0;
    }

    track(start) {
        this.current = null;
        this.pending++;
        const finish = () => {
            if (--this.pending === 0) {
                this.current = Symbol();
            }
        };
        try {
            return start().finally(finish);
        }
        catch (error) {
            finish();
            throw error;
        }
    }
}

// the one parameter of the shared escrow calls: p0, an object in a POST body or JSON in the query
export const paramsOf = req => {
    try {
        const p = req.method === 'POST' ? req.body?.p0 : req.query?.p0;
        const v = typeof p === 'string' ? JSON.parse(p) : p;
        return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    }
    catch (e) {
        return null;
    }
};
export const fail = (res, message, status = 200) => res.status(status).send({api_status: 'fail', api_message: message});

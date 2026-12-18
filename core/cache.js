import _ from 'lodash';
import task from './task';


class Cache {
    constructor() {
        this.initialized = false;
        this.jobRunning  = false;
        this.cache       = {};
    }

    _purgeCache() {
        const now = Date.now();
        _.each(_.keys(this.cache), store => {
            _.each(_.keys(this.cache[store]), key => {
                if (now > this.cache[store][key].purge_time) {
                    delete this.cache[store][key];
                }
            });
        });
    }

    removeCacheItem(store, key) {
        if (this.cache[store] && this.cache[store][key]) {
            delete this.cache[store][key];
        }
    }

    refreshCacheTime(store, key, cacheTime = 30000) {
        if (this.cache[store] && this.cache[store][key]) {
            this.cache[store][key].purge_time = Date.now() + cacheTime;
        }
    }

    setCacheItem(store, key, value, cacheTime = 30000, isCurrent) {
        if (!this.cache[store]) {
            this.cache[store] = {};
        }

        this.cache[store][key] = {
            value,
            purge_time: Date.now() + cacheTime
        };
        if (isCurrent) {
            this.cache[store][key].isCurrent = isCurrent;
        }
    }

    getCachedIfPresent(store, key, getter, cacheTime = 30000, onUpdate = null) {
        const cachedItem = this.getCacheItem(store, key);
        return cachedItem ? Promise.resolve(cachedItem) : getter().then(value => {
            if(!(_.isNil(value) || _.isArray(value) && _.isEmpty(value))) {
                this.setCacheItem(store, key, value, cacheTime);
            }
            if(onUpdate) {
                onUpdate(value);
            }
            return value;
        });
    }

    getCacheItem(store, key) {
        const entry = this.cache[store]?.[key];
        if (entry) {
            // Guarded entries can expire before the next periodic purge.
            if (entry.isCurrent && (Date.now() >= entry.purge_time || !entry.isCurrent())) {
                this.removeCacheItem(store, key);
                return null;
            }
            return entry.value;
        }
        return null;
    }

    initialize() {
        if (this.initialized) {
            if (!this.jobRunning) {
                task.scheduleTask('cache_purge', this._purgeCache.bind(this), 30000);
            }
            return Promise.resolve();
        }

        this.initialized = true;
        task.scheduleTask('cache_purge', this._purgeCache.bind(this), 30000);
        return Promise.resolve();
    }

    stop() {
        task.removeTask('cache_purge');
        this.jobRunning = false;
    }
}


export default new Cache();

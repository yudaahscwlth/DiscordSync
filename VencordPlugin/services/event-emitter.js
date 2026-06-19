/**
 * EventEmitter — A lightweight, browser-compatible implementation
 * of the Node.js EventEmitter for use inside Chrome Extensions.
 */
export default class EventEmitter {
  constructor() {
    this._listeners = {};
  }

  /**
   * Listen to an event
   * @param {string} event 
   * @param {function} fn 
   * @returns {function} Unsubscribe function
   */
  on(event, fn) {
    if (!this._listeners[event]) {
      this._listeners[event] = [];
    }
    this._listeners[event].push(fn);
    return () => this.off(event, fn);
  }

  /**
   * Stop listening to an event
   * @param {string} event 
   * @param {function} fn 
   */
  off(event, fn) {
    if (!this._listeners[event]) return;
    this._listeners[event] = this._listeners[event].filter(f => f !== fn);
  }

  /**
   * Emit an event to all listeners
   * @param {string} event 
   * @param {any} data 
   */
  emit(event, data) {
    if (!this._listeners[event]) return;
    this._listeners[event].forEach(fn => {
      try {
        fn(data);
      } catch (err) {
        console.error(`[EventEmitter] Error calling listener for "${event}":`, err);
      }
    });
  }
}

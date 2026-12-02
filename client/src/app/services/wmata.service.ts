import { Injectable } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable } from 'rxjs';

@Injectable({ providedIn: 'root' })
export class WmataService {
  private readonly base = '/api';

  constructor(private http: HttpClient) {}

  getLiveIncidents(): Observable<any> {
    return this.http.get(`${this.base}/incidents/live`);
  }

  getHistoricalIncidents(from: string, to: string): Observable<any> {
    const params = new HttpParams().set('from', from).set('to', to);
    return this.http.get(`${this.base}/incidents/history`, { params });
  }

  getLiveTrains(): Observable<any> {
    return this.http.get(`${this.base}/trains/live`);
  }

  getLocatedTrains(line?: string): Observable<any> {
    let params = new HttpParams();
    if (line) params = params.set('line', line);
    return this.http.get(`${this.base}/trains/located`, { params });
  }

  getHistoricalTrains(from: string, to: string, line?: string): Observable<any> {
    let params = new HttpParams().set('from', from).set('to', to);
    if (line) params = params.set('line', line);
    return this.http.get(`${this.base}/trains/history`, { params });
  }

  getLiveElevators(): Observable<any> {
    return this.http.get(`${this.base}/elevators/live`);
  }

  getHistoricalElevators(from: string, to: string): Observable<any> {
    const params = new HttpParams().set('from', from).set('to', to);
    return this.http.get(`${this.base}/elevators/history`, { params });
  }

  getPredictions(stationCode: string): Observable<any> {
    return this.http.get(`${this.base}/predictions/${stationCode}`);
  }

  getLiveAdherence(): Observable<any> {
    return this.http.get(`${this.base}/adherence/live`);
  }

  getHistoricalAdherence(from: string, to: string, line?: string): Observable<any> {
    let params = new HttpParams().set('from', from).set('to', to);
    if (line) params = params.set('line', line);
    return this.http.get(`${this.base}/adherence/history`, { params });
  }

  getAdherenceSnapshot(at: string): Observable<any> {
    const params = new HttpParams().set('at', at);
    return this.http.get(`${this.base}/adherence/snapshot`, { params });
  }

  getLiveOutages(): Observable<any[]> {
    return this.http.get<any[]>(`${this.base}/outages`);
  }

  getOutageHistory(from: string, to: string): Observable<any> {
    const params = new HttpParams().set('from', from).set('to', to);
    return this.http.get(`${this.base}/outages/history`, { params });
  }

  getMapData(): Observable<any> {
    return this.http.get(`${this.base}/map`);
  }

  getBusMapData(): Observable<any> {
    return this.http.get(`${this.base}/bus/map`);
  }

  getBusIncidentHistory(startTime: string, endTime: string, routeId?: string): Observable<any> {
    let params = new HttpParams().set('startTime', startTime).set('endTime', endTime);
    if (routeId) params = params.set('routeId', routeId);
    return this.http.get(`${this.base}/bus/incidents/history`, { params });
  }

  getTripUpdates(line?: string): Observable<any> {
    let params = new HttpParams();
    if (line) params = params.set('line', line);
    return this.http.get(`${this.base}/trains/trip-updates`, { params });
  }

  getLiveScheduleAdherence(): Observable<any> {
    return this.http.get(`${this.base}/adherence/schedule/live`);
  }

  getHistoricalScheduleAdherence(from: string, to: string, line?: string): Observable<any> {
    let params = new HttpParams().set('from', from).set('to', to);
    if (line) params = params.set('line', line);
    return this.http.get(`${this.base}/adherence/schedule/history`, { params });
  }

  getScheduleAdherenceSnapshot(at: string): Observable<any> {
    const params = new HttpParams().set('at', at);
    return this.http.get(`${this.base}/adherence/schedule/snapshot`, { params });
  }

  getLiveBusScheduleAdherence(route?: string): Observable<any> {
    let params = new HttpParams();
    if (route) params = params.set('route', route);
    return this.http.get(`${this.base}/bus/adherence/schedule/live`, { params });
  }

  getHistoricalBusScheduleAdherence(from: string, to: string, route?: string): Observable<any> {
    let params = new HttpParams().set('from', from).set('to', to);
    if (route) params = params.set('route', route);
    return this.http.get(`${this.base}/bus/adherence/schedule/history`, { params });
  }

  getBusScheduleAdherenceSnapshot(at: string): Observable<any> {
    const params = new HttpParams().set('at', at);
    return this.http.get(`${this.base}/bus/adherence/schedule/snapshot`, { params });
  }

  getBusScheduleRoutes(): Observable<any> {
    return this.http.get(`${this.base}/schedule/bus/routes`);
  }

  getAlerts(filters: {
    status?: 'open' | 'resolved';
    mode?: string;
    severity?: string;
    from?: string;
    to?: string;
    page?: number;
    limit?: number;
  } = {}): Observable<any> {
    let params = new HttpParams();
    for (const [key, value] of Object.entries(filters)) {
      if (value !== undefined && value !== null && value !== '') params = params.set(key, String(value));
    }
    return this.http.get(`${this.base}/alerts`, { params });
  }

  getAlertSummary(): Observable<any> {
    return this.http.get(`${this.base}/alerts/summary`);
  }

  getAlert(id: string): Observable<any> {
    return this.http.get(`${this.base}/alerts/${encodeURIComponent(id)}`);
  }
}

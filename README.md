# NexusRelief

### Emergency Response & Disaster Relief Coordination Platform

**Live Demo:** https://nexusrelief-app.vercel.app/login  
**GitHub:** https://github.com/5345368manideep7-design/NexusRelief

## 1. Project Overview

NexusRelief is an emergency response and disaster relief coordination platform designed to help responders organize incidents, discover nearby hospitals, and coordinate relief operations.

## 2. Problem Statement

During floods, earthquakes, and other emergencies, responders need reliable information about incidents, affected areas, hospitals, and available resources. Disconnected information can slow down coordination and response.

NexusRelief aims to bring these activities together in one platform.

## 3. Key Features

- User registration and login.
- Owner and user dashboards.
- Emergency incident management.
- Incident severity and status tracking.
- Hospital and shelter location management.
- Map-based location discovery.
- Google Maps integration when configured.
- Relief inventory management.
- Vehicle and mission management.
- Emergency response coordination.

## 4. How the Solution Works

1. Users register or log in to the platform.
2. Authorized users access the relevant dashboard.
3. Emergency incidents can be recorded and managed.
4. Responders can view relevant locations and available resources.
5. Relief operations can be coordinated through the platform.

## 5. Technology Stack

- **Backend:** Python, FastAPI
- **Frontend:** HTML, CSS, JavaScript
- **Database:** SQLite
- **Authentication:** Password hashing and session-based authentication
- **Maps:** Google Maps integrations and map fallback options

## 6. API Configuration

The application supports Google Maps API configuration through environment variables:

- `GOOGLE_MAPS_API_KEY`
- `GOOGLE_MAPS_BROWSER_KEY`

Keep secret keys out of source control. Configure appropriate API restrictions before deployment.

## 7. Assumptions and Limitations

- The platform is a prototype for emergency response coordination.
- External map features depend on API configuration and availability.
- Location discovery does not guarantee real-time hospital capacity or bed availability.
- SQLite storage on serverless deployment may not provide persistent records.
- The platform does not replace official emergency services or verified emergency instructions.

## 8. Current Development Status

NexusRelief is actively being developed and tested. Features and improvements are ongoing, and some limitations may remain.